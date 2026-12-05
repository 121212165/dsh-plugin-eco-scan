/** Out-of-sample calibration. With at least two snapshots we can ask the only
 * question that matters: did the ranking at T0 predict what actually grew by
 * T1? Spearman over ranks, not Pearson over levels, because both signals are
 * monotone at best.
 *
 * v2 compares the same npm package across consecutive windows (walk-forward),
 * pairs by (repoId, npmName) when per-package snapshots exist, falls back to the
 * legacy repo-level baseline when they do not, and fails closed (`not_identifiable`)
 * instead of publishing a fake negative correlation from too little data. A
 * deterministic bootstrap gives a 95% CI around the velocity Spearman. */
import type { EcoDb } from './db.ts';
import { scoredSet } from './queries.ts';
import { snapshotDates, snapshotNpmRows } from './storage.ts';
import { MIN_PREV_FOR_VELOCITY, percentile, smoothedGrowth } from './scoring.ts';
import type { SnapshotNpmRow } from './types.ts';
import { round } from './util.ts';

export interface CalibrationPair {
  repoId: string;
  npmName?: string;
  velocity: number;
  score: number;
  baseline: number;
  realized: number;
  fromWeekly: number;
  toWeekly: number;
}

export interface CalibrationReport {
  from: string | null;
  to: string | null;
  pairs: number;
  nEff: number;
  windows: number;
  packageLevel: boolean;
  identifiable: boolean;
  ci: { low: number; high: number } | null;
  spearman: number | null;
  scoreSpearman: number | null;
  baselineSpearman: number | null;
  topOverlap: { k: number; velocity: number; score: number; baseline: number } | null;
  reason: string | null;
  rows: CalibrationPair[];
}

export function ranks(values: readonly number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value || a.index - b.index);
  const out = new Array<number>(values.length);
  let cursor = 0;
  while (cursor < order.length) {
    let end = cursor;
    while (end + 1 < order.length && order[end + 1]?.value === order[cursor]?.value) end++;
    const rank = (cursor + end) / 2 + 1;
    for (let index = cursor; index <= end; index++) out[order[index]?.index ?? 0] = rank;
    cursor = end + 1;
  }
  return out;
}

/** Pearson correlation of ranks; null when there is too little data or one side
 * is constant (undefined correlation, not zero). */
export function spearman(xs: readonly number[], ys: readonly number[]): number | null {
  if (xs.length !== ys.length || xs.length < 3) return null;
  const rx = ranks(xs);
  const ry = ranks(ys);
  const n = rx.length;
  const mx = rx.reduce((sum, value) => sum + value, 0) / n;
  const my = ry.reduce((sum, value) => sum + value, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let index = 0; index < n; index++) {
    const a = (rx[index] ?? 0) - mx;
    const b = (ry[index] ?? 0) - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const denom = Math.sqrt(dx * dy);
  return denom === 0 ? null : round(num / denom, 4);
}

/** mulberry32: tiny deterministic PRNG so a calibration report is reproducible
 * from the same pairs, seed and bootstrap count. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pair identity: package-level pairs are keyed by (repoId, npmName); legacy
 * pairs have no package and stay repo-scoped. */
function pairKey(pair: CalibrationPair): string {
  return pair.npmName === undefined ? pair.repoId : `${pair.repoId}\u0000${pair.npmName}`;
}

function packageKey(row: { repoId: string; npmName: string }): string {
  return `${row.repoId}\u0000${row.npmName}`;
}

/** Bootstrap 95% CI for the velocity Spearman. Resamples pair indices with
 * replacement, drops resamples with <3 pairs or a constant side, then takes the
 * 2.5/97.5 percentiles. Null when no resample produced a defined correlation. */
function bootstrapCi(pairs: readonly CalibrationPair[], runs: number): { low: number; high: number } | null {
  if (pairs.length < 3 || runs <= 0) return null;
  const random = mulberry32(42);
  const values: number[] = [];
  for (let run = 0; run < runs; run++) {
    const sample: CalibrationPair[] = [];
    for (let index = 0; index < pairs.length; index++) {
      const pick = pairs[Math.floor(random() * pairs.length)];
      if (pick) sample.push(pick);
    }
    if (sample.length < 3) continue;
    const rho = spearman(
      sample.map((pair) => pair.velocity),
      sample.map((pair) => pair.realized),
    );
    if (rho !== null) values.push(rho);
  }
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const low = percentile(values, 0.025);
  const high = percentile(values, 0.975);
  if (low === null || high === null) return null;
  return { low: round(low, 4), high: round(high, 4) };
}

function overlap(pairs: readonly CalibrationPair[], by: (pair: CalibrationPair) => number, k: number): Set<string> {
  return new Set(
    [...pairs]
      .sort((a, b) => by(b) - by(a) || pairKey(a).localeCompare(pairKey(b)))
      .slice(0, k)
      .map((pair) => pairKey(pair)),
  );
}

/** Point-in-time weekly downloads for one snapshot date. Legacy fallback only:
 * never read the current `npm_packages` row, which would contaminate a
 * historical baseline with today's number and fake a zero change. */
function weeklyByRepo(db: EcoDb, date: string): Map<string, number | null> {
  const rows = db.raw.prepare('SELECT repo_id, npm_weekly FROM snapshots WHERE scan_date = ?').all(date) as {
    repo_id: string;
    npm_weekly: number | null;
  }[];
  const out = new Map<string, number | null>();
  for (const row of rows) out.set(row.repo_id, row.npm_weekly);
  return out;
}

export function calibrate(
  db: EcoDb,
  options: {
    from?: string;
    to?: string;
    k?: number;
    minPairs?: number;
    minEff?: number;
    minWindows?: number;
    minCoverage?: number;
    bootstrap?: number;
  } = {},
): CalibrationReport {
  const dates = snapshotDates(db);
  const k = Math.max(1, options.k ?? 10);
  const minPairs = options.minPairs ?? 30;
  const minEff = options.minEff ?? 30;
  const minWindows = options.minWindows ?? 2;
  const minCoverage = options.minCoverage ?? 0.2;
  const bootstrapRuns = Math.min(1000, Math.max(0, Math.floor(options.bootstrap ?? 300)));

  const explicitFrom = options.from ?? null;
  const explicitTo = options.to ?? null;
  const fallbackTo = explicitTo ?? dates[dates.length - 1] ?? null;
  const fallbackFrom = explicitFrom ?? (fallbackTo ? [...dates].reverse().find((date) => date < fallbackTo) ?? null : null);

  // Walk-forward: one explicit window when both dates are given, otherwise every
  // consecutive snapshot pair.
  const windows: { from: string; to: string }[] = [];
  if (explicitFrom && explicitTo) {
    if (explicitFrom < explicitTo) windows.push({ from: explicitFrom, to: explicitTo });
  } else {
    for (let index = 0; index + 1 < dates.length; index++) {
      const from = dates[index]!;
      const to = dates[index + 1]!;
      if (from < to) windows.push({ from, to });
    }
  }

  if (!windows.length) {
    return {
      from: fallbackFrom,
      to: fallbackTo,
      pairs: 0,
      nEff: 0,
      windows: 0,
      packageLevel: false,
      identifiable: false,
      ci: null,
      spearman: null,
      scoreSpearman: null,
      baselineSpearman: null,
      topOverlap: null,
      reason: '需要至少两个不同日期的快照才能做样本外校准（先跑两次 /eco-scan）',
      rows: [],
    };
  }

  const pairs: CalibrationPair[] = [];
  const seenPackages = new Set<string>();
  const seenRepos = new Set<string>();
  const contributing: { from: string; to: string }[] = [];
  let packageLevel = false;
  let denominator = 0;
  let denominatorCaptured = false;

  for (const window of windows) {
    const fromSet = scoredSet(db, window.from);
    const fromScores = new Map(fromSet.scores.map((score) => [score.repoId, score]));
    if (!denominatorCaptured) {
      denominator = fromSet.scores.filter((score) => score.npmWeekly !== null).length;
      denominatorCaptured = true;
    }

    const fromPkg = snapshotNpmRows(db, window.from);
    const toPkg = snapshotNpmRows(db, window.to);
    let added = 0;

    if (fromPkg.length && toPkg.length) {
      const toByKey = new Map<string, SnapshotNpmRow>();
      for (const row of toPkg) toByKey.set(packageKey(row), row);
      for (const row of fromPkg) {
        const later = toByKey.get(packageKey(row));
        if (!later) continue;
        if (row.weekly === null || row.weekly < MIN_PREV_FOR_VELOCITY || later.weekly === null) continue;
        const score = fromScores.get(row.repoId);
        if (!score || score.insufficient) continue;
        const realized = smoothedGrowth(later.weekly, row.weekly);
        if (realized === null) continue;
        packageLevel = true;
        const key = packageKey(row);
        if (seenPackages.has(key)) continue;
        seenPackages.add(key);
        pairs.push({
          repoId: row.repoId,
          npmName: row.npmName,
          velocity: score.velocity,
          score: score.score,
          baseline: row.weekly,
          realized,
          fromWeekly: row.weekly,
          toWeekly: later.weekly,
        });
        added++;
      }
    } else {
      const fromWeekly = weeklyByRepo(db, window.from);
      const toWeekly = weeklyByRepo(db, window.to);
      for (const score of fromSet.scores) {
        if (score.insufficient) continue;
        const earlier = fromWeekly.get(score.repoId);
        if (earlier === null || earlier === undefined || earlier < MIN_PREV_FOR_VELOCITY) continue;
        const later = toWeekly.get(score.repoId);
        if (later === null || later === undefined) continue;
        const realized = smoothedGrowth(later, earlier);
        if (realized === null) continue;
        if (seenRepos.has(score.repoId)) continue;
        seenRepos.add(score.repoId);
        pairs.push({
          repoId: score.repoId,
          velocity: score.velocity,
          score: score.score,
          baseline: earlier,
          realized,
          fromWeekly: earlier,
          toWeekly: later,
        });
        added++;
      }
    }

    if (added > 0) contributing.push(window);
  }

  const identities = new Set<string>();
  for (const pair of pairs) identities.add(packageLevel ? `${pair.repoId}\u0000${pair.npmName ?? ''}` : pair.repoId);
  const nEff = identities.size;
  const coverage = pairs.length / Math.max(1, denominator);
  const from = contributing[0]?.from ?? windows[0]!.from;
  const to = contributing[contributing.length - 1]?.to ?? windows[windows.length - 1]!.to;
  const rows = [...pairs].sort((a, b) => b.velocity - a.velocity || pairKey(a).localeCompare(pairKey(b))).slice(0, 10);

  const base = {
    from,
    to,
    pairs: pairs.length,
    nEff,
    windows: contributing.length,
    packageLevel,
    rows,
  };

  if (pairs.length < 3) {
    return {
      ...base,
      identifiable: false,
      ci: null,
      spearman: null,
      scoreSpearman: null,
      baselineSpearman: null,
      topOverlap: null,
      reason: '两期重叠且有双侧周下载的仓库不足 3 个，无法计算秩相关',
    };
  }

  const shortfalls: string[] = [];
  if (pairs.length < minPairs) shortfalls.push(`样本=${pairs.length} < ${minPairs}`);
  if (nEff < minEff) shortfalls.push(`n_eff=${nEff} < ${minEff}`);
  if (contributing.length < minWindows) shortfalls.push(`窗口=${contributing.length} < ${minWindows}`);
  if (coverage < minCoverage) shortfalls.push(`覆盖=${round(coverage, 3)} < ${minCoverage}`);
  if (shortfalls.length) {
    return {
      ...base,
      identifiable: false,
      ci: null,
      spearman: null,
      scoreSpearman: null,
      baselineSpearman: null,
      topOverlap: null,
      reason: `样本不足：${shortfalls.join('、')}，校准不可识别（not_identifiable）`,
    };
  }

  const realized = pairs.map((pair) => pair.realized);
  const realizedTop = overlap(pairs, (pair) => pair.realized, k);
  const hits = (by: (pair: CalibrationPair) => number): number => [...overlap(pairs, by, k)].filter((id) => realizedTop.has(id)).length;

  return {
    ...base,
    identifiable: true,
    ci: bootstrapCi(pairs, bootstrapRuns),
    spearman: spearman(
      pairs.map((pair) => pair.velocity),
      realized,
    ),
    scoreSpearman: spearman(
      pairs.map((pair) => pair.score),
      realized,
    ),
    baselineSpearman: spearman(
      pairs.map((pair) => pair.baseline),
      realized,
    ),
    topOverlap: {
      k,
      velocity: hits((pair) => pair.velocity),
      score: hits((pair) => pair.score),
      baseline: hits((pair) => pair.baseline),
    },
    reason: null,
  };
}

export function renderCalibration(report: CalibrationReport): string {
  if (report.reason) return `校准 ${report.from ?? '?'} → ${report.to ?? '?'}：${report.reason}`;
  const lines = [
    `样本外校准 ${report.from} → ${report.to} · ${report.pairs} 个双边可测仓库 · n_eff ${report.nEff} · 窗口 ${report.windows}`,
    `秩相关（预测 vs 实际变化）：velocity ${fmt(report.spearman)} · 综合分 ${fmt(report.scoreSpearman)} · 基线「周下载最大」 ${fmt(report.baselineSpearman)}`,
  ];
  if (report.ci) lines.push(`velocity ρ 的 bootstrap 95% CI：[${report.ci.low}, ${report.ci.high}]`);
  if (report.topOverlap) {
    const { k, velocity, score, baseline } = report.topOverlap;
    lines.push(`Top${k} 命中（实际变化 Top${k}）：velocity ${velocity}/${k} · 综合分 ${score}/${k} · 基线 ${baseline}/${k}`);
  }
  if (report.rows.length) {
    lines.push('前 10 个高 velocity 仓库的实际变化：');
    for (const row of report.rows) {
      const pct = Math.round(row.realized * 1000) / 10;
      const label = row.npmName === undefined ? row.repoId : `${row.repoId} (${row.npmName})`;
      lines.push(`  ${label.padEnd(40)} ${row.fromWeekly} → ${row.toWeekly}（${pct >= 0 ? '+' : ''}${pct}%） v${row.velocity}`);
    }
  }
  return lines.join('\n');
}

function fmt(value: number | null): string {
  return value === null ? 'n/a' : String(value);
}
