/** Read-only query layer. Everything the commands/tools show is derived here
 * from the snapshots table, so scores are recomputable and auditable rather
 * than being opaque numbers written by a previous run. */
import type { EcoDb } from './db.ts';
import {
  allSegments,
  isMaterializedDate,
  previousSnapshotDate,
  snapshotDates,
  snapshotNpmRows,
  snapshotsForDate,
} from './storage.ts';
import type { DiffRow, OverviewRow, SnapshotNpmRow, StoredRepo, TopRow } from './types.ts';
import { round } from './util.ts';
import { scoreRepos, type ScoreInput, type ScoreResult } from './scoring.ts';

interface ScoreQueryRow {
  repoId: string;
  stars: number;
  npmWeekly: number | null;
  releaseDownloads: number | null;
  segment: string;
  createdAt: string;
  pushedAt: string;
  ci: number | null;
  testsCount: number | null;
  issueCloseHours: number | null;
  npmName: string | null;
  mapConfidence: number | null;
  pkgWeekly: number | null;
  pkgPrev: number | null;
  archived: boolean;
}

export interface ScoredSet {
  date: string | null;
  previousDate: string | null;
  scores: ScoreResult[];
}

const SCORE_COLUMNS = `s.repo_id, s.stars, s.npm_weekly, s.release_downloads, s.segment,
       r.created_at, r.pushed_at, r.ci, r.tests_count, r.issue_close_hours,
       m.npm_name, m.confidence, p.weekly_downloads, p.range_prev, r.archived`;

/** Arrays instead of one object per row: at 10k repos the row shape is the
 * dominant allocation, and the column order is fixed by SCORE_COLUMNS. */
function rowFromArray(values: unknown[]): ScoreQueryRow {
  return {
    repoId: String(values[0]),
    stars: Number(values[1] ?? 0),
    npmWeekly: values[2] === null || values[2] === undefined ? null : Number(values[2]),
    releaseDownloads: values[3] === null || values[3] === undefined ? null : Number(values[3]),
    segment: String(values[4] ?? 'other'),
    createdAt: String(values[5] ?? ''),
    pushedAt: String(values[6] ?? ''),
    ci: values[7] === null || values[7] === undefined ? null : Number(values[7]),
    testsCount: values[8] === null || values[8] === undefined ? null : Number(values[8]),
    issueCloseHours: values[9] === null || values[9] === undefined ? null : Number(values[9]),
    npmName: values[10] === null || values[10] === undefined ? null : String(values[10]),
    mapConfidence: values[11] === null || values[11] === undefined ? null : Number(values[11]),
    pkgWeekly: values[12] === null || values[12] === undefined ? null : Number(values[12]),
    pkgPrev: values[13] === null || values[13] === undefined ? null : Number(values[13]),
    archived: Number(values[14] ?? 0) !== 0,
  };
}

function descriptions(db: EcoDb, ids: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const rows = db.raw
    .prepare(`SELECT id, description FROM repos WHERE id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids) as unknown as { id: string; description: string }[];
  for (const row of rows) out.set(row.id, row.description);
  return out;
}

interface ScanGateRow {
  status: string;
  repo_count: number;
  checkpoint: string;
}

function checkpointDone(checkpoint: string): string[] {
  try {
    const parsed: unknown = JSON.parse(checkpoint);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const done = (parsed as Record<string, unknown>).done;
      if (Array.isArray(done)) return done.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // legacy/non-JSON checkpoint: treat as unknown
  }
  return [];
}

/** Newest snapshot date that is safe to read. A date with no scans row is
 * legacy seed data (adopt it); a date with an `ok` scan is complete; otherwise
 * it is only accepted when an interrupted scan checkpointed the snapshot stage
 * and still wrote at least 90% of the previous day's rows. */
export function qualifiedLatestSnapshotDate(db: EcoDb): string | null {
  const dates = snapshotDates(db).reverse();
  if (!dates.length) return null;
  for (let index = 0; index < dates.length; index++) {
    const date = dates[index]!;
    const scans = db.raw
      .prepare('SELECT status, repo_count, checkpoint FROM scans WHERE scan_date = ?')
      .all(date) as unknown as ScanGateRow[];
    if (!scans.length) return date;
    if (scans.some((scan) => scan.status === 'ok')) return date;
    const previousDate = dates[index + 1];
    let previousCount: number | null = null;
    if (previousDate) {
      previousCount = snapshotsForDate(db, previousDate).length;
    }
    const qualified = scans.some((scan) => {
      const done = checkpointDone(scan.checkpoint);
      // A snapshot written by a scan whose npm stage never completed carries
      // stale download counts; it must not become the board's default day.
      if (!done.includes('snapshot') || !done.includes('npm')) return false;
      return previousCount === null || scan.repo_count >= previousCount * 0.9;
    });
    if (qualified) return date;
  }
  return dates[0]!;
}

/** True when package `a` should represent a repo ahead of `b`: the highest
 * non-null weekly first, then the lexicographically smallest package name so
 * the choice is deterministic across runs. */
function betterPackage(a: SnapshotNpmRow, b: SnapshotNpmRow): boolean {
  if (a.weekly !== null && b.weekly === null) return true;
  if (a.weekly === null && b.weekly !== null) return false;
  if (a.weekly !== null && b.weekly !== null && a.weekly !== b.weekly) return a.weekly > b.weekly;
  return a.npmName < b.npmName;
}

export function scoredSet(db: EcoDb, date?: string, now = new Date()): ScoredSet {
  const target = date ?? qualifiedLatestSnapshotDate(db);
  if (!target) return { date: null, previousDate: null, scores: [] };
  const previous = previousSnapshotDate(db, target);

  const prevWeekly = new Map<string, number | null>();
  if (previous) {
    for (const row of snapshotsForDate(db, previous)) prevWeekly.set(row.repoId, row.npmWeekly);
  }

  // Package-level identity: snapshot npm_weekly is a repo-wide sum over a
  // mapping that is rebuilt every scan, so the per-package window written at
  // snapshot time is the only stable cross-date baseline.
  const bestPackage = new Map<string, SnapshotNpmRow>();
  for (const pkg of snapshotNpmRows(db, target)) {
    const current = bestPackage.get(pkg.repoId);
    if (!current || betterPackage(pkg, current)) bestPackage.set(pkg.repoId, pkg);
  }
  const prevByKey = new Map<string, SnapshotNpmRow>();
  if (previous) {
    for (const pkg of snapshotNpmRows(db, previous)) prevByKey.set(`${pkg.repoId}\u0000${pkg.npmName}`, pkg);
  }

  // The source table is selected from a boolean, never from user input: the
  // materialised latest day is a full population, older days are exact rows.
  const source = isMaterializedDate(db, target) ? 'latest_snapshots' : 'snapshots';
  const statement = db.raw.prepare(
    `SELECT ${SCORE_COLUMNS}
     FROM ${source} s
     JOIN repos r ON r.id = s.repo_id
     LEFT JOIN repo_npm_map m ON m.repo_id = s.repo_id
     LEFT JOIN npm_packages p ON p.name = m.npm_name
     WHERE s.scan_date = ?`,
  );
  statement.setReturnArrays(true);
  const rows = (statement.all(target) as unknown as unknown[][]).map(rowFromArray);

  const best = new Map<string, ScoreQueryRow>();
  for (const row of rows) {
    if (row.archived) continue; // an archived repo must never rank
    const current = best.get(row.repoId);
    if (!current) {
      best.set(row.repoId, row);
      continue;
    }
    const confidence = row.mapConfidence ?? -1;
    const currentConfidence = current.mapConfidence ?? -1;
    if (confidence > currentConfidence || (confidence === currentConfidence && String(row.npmName) < String(current.npmName))) {
      best.set(row.repoId, row);
    }
  }

  const inputs: ScoreInput[] = [];
  for (const row of best.values()) {
    const mapped = row.npmName !== null;
    const fromSnapshot = prevWeekly.get(row.repoId);
    const snapshotWeekly = row.npmWeekly ?? (mapped ? row.pkgWeekly : null);
    const snapshotPrev = fromSnapshot !== undefined ? fromSnapshot : mapped ? row.pkgPrev : null;
    const pkg = bestPackage.get(row.repoId);
    let weekly = snapshotWeekly;
    let prev = snapshotPrev;
    let packageStable: boolean | undefined;
    let mappingSource: string | null | undefined;
    if (pkg) {
      weekly = pkg.weekly ?? snapshotWeekly;
      mappingSource = pkg.mappingSource;
      const previousPackage = prevByKey.get(`${row.repoId}\u0000${pkg.npmName}`);
      if (previousPackage) {
        prev = previousPackage.weekly ?? snapshotPrev;
        packageStable = true;
      } else {
        prev = pkg.prev ?? snapshotPrev;
        packageStable = false;
      }
    }
    inputs.push({
      repoId: row.repoId,
      segment: row.segment,
      stars: row.stars,
      description: '',
      weekly: weekly ?? null,
      prev: prev ?? null,
      releaseDownloads: row.releaseDownloads,
      createdAt: row.createdAt,
      pushedAt: row.pushedAt,
      ci: row.ci === null ? null : row.ci !== 0,
      testsCount: row.testsCount,
      issueCloseHours: row.issueCloseHours,
      ...(row.archived ? { archived: row.archived } : {}),
      ...(packageStable !== undefined ? { packageStable } : {}),
      ...(mappingSource !== undefined ? { mappingSource } : {}),
    });
  }
  return { date: target, previousDate: previous, scores: scoreRepos(inputs, { now }) };
}

export function topRowsFromSet(
  db: EcoDb,
  set: ScoredSet,
  options: { segment?: string | null; limit?: number; includeInsufficient?: boolean } = {},
): { date: string | null; rows: TopRow[] } {
  const limit = Math.max(1, options.limit ?? 10);
  const selected = set.scores
    .filter((row) => (options.segment ? row.segment === options.segment : true))
    .filter((row) => options.includeInsufficient || !row.insufficient)
    .slice(0, limit);
  const byId = descriptions(db, selected.map((row) => row.repoId));
  const rows = selected.map((row) => toTopRow(row, byId.get(row.repoId) ?? ''));
  return { date: set.date, rows };
}

export function topRows(db: EcoDb, options: { segment?: string | null; limit?: number; date?: string; includeInsufficient?: boolean } = {}): {
  date: string | null;
  rows: TopRow[];
} {
  return topRowsFromSet(db, scoredSet(db, options.date), options);
}

function toTopRow(row: ScoreResult, description: string): TopRow {
  return {
    repoId: row.repoId,
    segment: row.segment,
    score: row.score,
    velocity: row.velocity,
    adoption: row.adoption,
    quality: row.quality,
    maintenance: row.maintenance,
    cohort: row.cohort,
    rank: row.rank,
    insufficient: row.insufficient,
    outlier: row.outlier,
    npmWeekly: row.npmWeekly,
    releaseDownloads: row.releaseDownloads,
    stars: row.stars,
    description,
    ...(row.packageStable !== undefined ? { packageStable: row.packageStable } : {}),
    ...(row.mappingSource !== undefined ? { mappingSource: row.mappingSource } : {}),
    ...(row.winsorized !== undefined ? { winsorized: row.winsorized } : {}),
  };
}

export function diffRows(db: EcoDb, toDate?: string, fromDate?: string): {
  from: string | null;
  to: string | null;
  rows: DiffRow[];
} {
  const to = toDate ?? qualifiedLatestSnapshotDate(db);
  if (!to) return { from: null, to: null, rows: [] };
  const from = fromDate ?? previousSnapshotDate(db, to);
  const toSnaps = snapshotsForDate(db, to);
  const fromSnaps = from ? snapshotsForDate(db, from) : [];
  const before = new Map(fromSnaps.map((row) => [row.repoId, row]));
  const rows: DiffRow[] = [];
  for (const snap of toSnaps) {
    const prev = before.get(snap.repoId) ?? null;
    const starsDelta = snap.stars - (prev?.stars ?? snap.stars);
    const npmDelta = prev && prev.npmWeekly !== null && snap.npmWeekly !== null ? snap.npmWeekly - prev.npmWeekly : null;
    const releaseDelta =
      prev && prev.releaseDownloads !== null && snap.releaseDownloads !== null ? snap.releaseDownloads - prev.releaseDownloads : null;
    rows.push({
      repoId: snap.repoId,
      segment: snap.segment,
      from: prev
        ? { date: prev.date, stars: prev.stars, npmWeekly: prev.npmWeekly, releaseDownloads: prev.releaseDownloads }
        : null,
      to: { date: snap.date, stars: snap.stars, npmWeekly: snap.npmWeekly, releaseDownloads: snap.releaseDownloads },
      starsDelta,
      npmDelta,
      releaseDelta,
    });
  }
  rows.sort((a, b) => (b.npmDelta ?? b.starsDelta) - (a.npmDelta ?? a.starsDelta));
  return { from, to, rows };
}

 export function overview(db: EcoDb, date?: string): { date: string | null; rows: OverviewRow[]; totalRepos: number; mapped: number } {
  const target = date ?? qualifiedLatestSnapshotDate(db);
  if (!target) return { date: null, rows: [], totalRepos: 0, mapped: 0 };
  const snaps = snapshotsForDate(db, target);
  const labels = allSegments(db);
  const segmentsByRepo = new Map<string, string[]>();
  for (const snap of snaps) {
    const own = labels.get(snap.repoId);
    segmentsByRepo.set(snap.repoId, own && own.length ? own.map((label) => label.segment) : [snap.segment]);
  }
  const groups = new Map<string, { repos: number; stars: number; weekly: number; labelTotal: number }>();
  for (const snap of snaps) {
    const assigned = segmentsByRepo.get(snap.repoId) ?? [snap.segment];
    for (const segment of assigned) {
      const group = groups.get(segment) ?? { repos: 0, stars: 0, weekly: 0, labelTotal: 0 };
      group.repos += 1;
      group.stars += snap.stars;
      group.weekly += snap.npmWeekly ?? 0;
      group.labelTotal += assigned.length;
      groups.set(segment, group);
    }
  }
  const rows: OverviewRow[] = [...groups.entries()].map(([segment, group]) => {
    const groupStars = snaps
      .filter((snap) => (segmentsByRepo.get(snap.repoId) ?? []).includes(segment))
      .map((snap) => snap.stars)
      .sort((a, b) => a - b);
    const medianStars = groupStars.length ? groupStars[Math.floor(groupStars.length / 2)] ?? 0 : 0;
    return {
      segment,
      repos: group.repos,
      stars: group.stars,
      weeklyDownloads: group.weekly,
      medianStars,
      multiLabel: group.labelTotal / Math.max(1, group.repos),
    };
  });
  rows.sort((a, b) => b.weeklyDownloads - a.weeklyDownloads || b.stars - a.stars);
  const mappedRows = db.raw.prepare('SELECT COUNT(DISTINCT repo_id) AS n FROM repo_npm_map').get() as { n: number } | undefined;
  return { date: target, rows, totalRepos: snaps.length, mapped: mappedRows?.n ?? 0 };
}

export function unmatchedRepos(db: EcoDb): StoredRepo[] {
  const rows = db.raw
    .prepare(
      `SELECT r.* FROM repos r LEFT JOIN repo_npm_map m ON m.repo_id = r.id
       WHERE m.repo_id IS NULL AND r.archived = 0 ORDER BY r.stars DESC`,
    )
    .all() as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    description: String(row.description ?? ''),
    stars: Number(row.stars ?? 0),
    forks: Number(row.forks ?? 0),
    openIssues: Number(row.open_issues ?? 0),
    language: (row.language as string | null) ?? null,
    license: (row.license as string | null) ?? null,
    topics: JSON.parse(String(row.topics ?? '[]')) as string[],
    createdAt: String(row.created_at ?? ''),
    pushedAt: String(row.pushed_at ?? ''),
    lastCommitAt: (row.last_commit_at as string | null) ?? null,
    contributors: (row.contributors_count as number | null) ?? null,
    ci: row.ci === null || row.ci === undefined ? null : Number(row.ci) !== 0,
    testsCount: (row.tests_count as number | null) ?? null,
    issueCloseHours: (row.issue_close_hours as number | null) ?? null,
    archived: Number(row.archived) !== 0,
    detailsFetchedAt: (row.details_fetched_at as string | null) ?? null,
    pkgName: (row.pkg_name as string | null) ?? null,
    pkgRepository: (row.pkg_repo as string | null) ?? null,
    updatedAt: String(row.updated_at ?? ''),
  }));
}

export interface SqlResult {
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

const TABLE_WHITELIST = new Set([
  'repos',
  'snapshots',
  'latest_snapshots',
  'snapshot_npm',
  'snapshot_monthly',
  'mapping_unmatched',
  'mapping_ambiguous',
  'npm_packages',
  'repo_npm_map',
  'segment_overrides',
  'repo_segments',
  'snapshot_segments',
  'scans',
  'scan_errors',
  'release_cache',
  'etag_cache',
  'alert_events',
  'meta',
  'schema_migrations',
]);

export class UnsafeQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeQueryError';
  }
}

/** Defence in depth: strip comments, allow a single SELECT/WITH statement, and
 * wrap it in a subquery so SQLite itself rejects any write. */
export function assertReadOnlySql(sql: string): string {
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .trim();
  if (!stripped) throw new UnsafeQueryError('empty SQL');
  const withoutTrailing = stripped.replace(/;\s*$/, '');
  if (withoutTrailing.includes(';')) throw new UnsafeQueryError('multiple statements are not allowed');
  if (!/^(select|with|explain)\b/i.test(withoutTrailing)) throw new UnsafeQueryError('only SELECT / WITH / EXPLAIN is allowed');
  if (/\b(insert|update|delete|drop|alter|create|replace|attach|detach|pragma|vacuum|reindex|begin|commit|rollback|savepoint)\b/i.test(withoutTrailing)) {
    throw new UnsafeQueryError('write keyword in query');
  }
  const referenced = [...withoutTrailing.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_]*)/gi)].map((match) => (match[1] ?? '').toLowerCase());
  const cteNames = new Set(
    [...withoutTrailing.matchAll(/\b([a-z_][a-z0-9_]*)\s+as\s*\(/gi)].map((match) => (match[1] ?? '').toLowerCase()).filter(Boolean),
  );
  for (const table of referenced) {
    if (!TABLE_WHITELIST.has(table) && !cteNames.has(table)) throw new UnsafeQueryError(`table not allowed: ${table}`);
  }
  return withoutTrailing;
}

export function queryReadOnly(db: EcoDb, sql: string, limit = 200): SqlResult {
  const safe = assertReadOnlySql(sql);
  const cap = Math.max(1, Math.min(1000, limit));
  const wrapped = /^explain\b/i.test(safe) ? safe : `SELECT * FROM (${safe}) LIMIT ${cap + 1}`;
  const statement = db.raw.prepare(wrapped);
  const raw = statement.all() as Record<string, unknown>[];
  const truncated = raw.length > cap;
  const rows = raw.slice(0, cap);
  const columns = statement.columns().map((column) => column.name);
  return { columns, rows, truncated };
}

export interface SnapshotExportRow {
  repoId: string;
  stars: number;
  npmWeekly: number | null;
  releaseDownloads: number | null;
  segment: string;
  segmentConfidence: number | null;
  npmRangeWeek: number | null;
  npmRangePrev: number | null;
}

/** Every snapshot of one day with the v1 audit fields plus the v2 additions
 * (segment confidence and both weeks of the npm range), so a JSONL dump can
 * rebuild the store without re-hitting the network. */
export function snapshotExportRows(db: EcoDb, date: string): SnapshotExportRow[] {
  const source = isMaterializedDate(db, date) ? 'latest_snapshots' : 'snapshots';
  const rows = db.raw
    .prepare(
      `SELECT s.repo_id AS repoId, s.stars, s.npm_weekly AS npmWeekly, s.release_downloads AS releaseDownloads,
              s.segment, s.segment_confidence AS segmentConfidence,
              SUM(p.range_week) AS npmRangeWeek, SUM(p.range_prev) AS npmRangePrev
       FROM ${source} s
       LEFT JOIN repo_npm_map m ON m.repo_id = s.repo_id
       LEFT JOIN npm_packages p ON p.name = m.npm_name
       WHERE s.scan_date = ?
       GROUP BY s.repo_id
       ORDER BY s.stars DESC, s.repo_id`,
    )
    .all(date) as unknown as SnapshotExportRow[];
  return rows.map((row) => ({
    ...row,
    npmRangeWeek: row.npmRangeWeek ?? null,
    npmRangePrev: row.npmRangePrev ?? null,
  }));
}

export function coverage(db: EcoDb): { repos: number; mapped: number; withWeekly: number; withReleases: number } {
  const repo = db.raw.prepare('SELECT COUNT(*) AS n FROM repos').get() as { n: number } | undefined;
  const mapped = db.raw.prepare('SELECT COUNT(DISTINCT repo_id) AS n FROM repo_npm_map').get() as { n: number } | undefined;
  const date = qualifiedLatestSnapshotDate(db);
  if (!date) return { repos: repo?.n ?? 0, mapped: mapped?.n ?? 0, withWeekly: 0, withReleases: 0 };
  const source = isMaterializedDate(db, date) ? 'latest_snapshots' : 'snapshots';
  const row = db.raw
    .prepare(
      `SELECT SUM(CASE WHEN npm_weekly IS NOT NULL THEN 1 ELSE 0 END) AS weekly,
              SUM(CASE WHEN release_downloads IS NOT NULL THEN 1 ELSE 0 END) AS releases
       FROM ${source} WHERE scan_date = ?`,
    )
    .get(date) as { weekly: number | null; releases: number | null } | undefined;
  return { repos: repo?.n ?? 0, mapped: mapped?.n ?? 0, withWeekly: row?.weekly ?? 0, withReleases: row?.releases ?? 0 };
}

export function scoreSummary(rows: readonly ScoreResult[]): { median: number; outliers: number; insufficient: number } {
  const scores = rows.map((row) => row.score).sort((a, b) => a - b);
  const mid = Math.floor(scores.length / 2);
  return {
    median: round(scores.length ? (scores.length % 2 ? (scores[mid] ?? 0) : ((scores[mid - 1] ?? 0) + (scores[mid] ?? 0)) / 2) : 0, 2),
    outliers: rows.filter((row) => row.outlier).length,
    insufficient: rows.filter((row) => row.insufficient).length,
  };
}
