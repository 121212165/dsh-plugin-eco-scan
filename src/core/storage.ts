/** Persistence API over the v2 schema. Every write is an idempotent upsert so
 * a crashed scan can be resumed without duplicating rows. */
import type { StatementSync } from 'node:sqlite';

import type { EcoDb } from './db.ts';
import { getMeta, setMeta, transaction } from './db.ts';
import type {
  ErrorsByStage,
  HealthReport,
  MappingRow,
  NpmStat,
  RepoFacts,
  ScanRecord,
  ScanStatus,
  SegmentLabel,
  SnapshotNpmRow,
  SnapshotNpmWrite,
  SnapshotRow,
  SnapshotWrite,
  StoredRepo,
} from './types.ts';
import { asStringArray, normalizeRepoId } from './util.ts';

/** Prepared statements are cached per connection: snapshot writes prepare the
 * same handful of SQL templates tens of thousands of times per scan otherwise. */
const statementCache = new WeakMap<EcoDb, Map<string, StatementSync>>();

function stmt(db: EcoDb, sql: string): StatementSync {
  let cached = statementCache.get(db);
  if (!cached) {
    cached = new Map<string, StatementSync>();
    statementCache.set(db, cached);
  }
  let statement = cached.get(sql);
  if (!statement) {
    statement = db.raw.prepare(sql);
    cached.set(sql, statement);
  }
  return statement;
}

interface RepoRow {
  id: string;
  description: string;
  stars: number;
  forks: number;
  open_issues: number;
  language: string | null;
  license: string | null;
  topics: string;
  created_at: string;
  pushed_at: string;
  last_commit_at: string | null;
  contributors_count: number | null;
  ci: number | null;
  tests_count: number | null;
  issue_close_hours: number | null;
  archived: number;
  details_fetched_at: string | null;
  node_id: string | null;
  pkg_name: string | null;
  pkg_repo: string | null;
  last_seen_at: string | null;
  updated_at: string;
}

function toRepo(row: RepoRow): StoredRepo {
  return {
    id: row.id,
    description: row.description,
    stars: row.stars,
    forks: row.forks,
    openIssues: row.open_issues,
    language: row.language,
    license: row.license,
    topics: asStringArray(JSON.parse(row.topics) as unknown),
    createdAt: row.created_at,
    pushedAt: row.pushed_at,
    lastCommitAt: row.last_commit_at,
    contributors: row.contributors_count,
    ci: row.ci === null ? null : row.ci !== 0,
    testsCount: row.tests_count,
    issueCloseHours: row.issue_close_hours,
    archived: row.archived !== 0,
    detailsFetchedAt: row.details_fetched_at,
    pkgName: row.pkg_name,
    pkgRepository: row.pkg_repo,
    ...(row.node_id ? { nodeId: row.node_id } : {}),
    updatedAt: row.updated_at,
  };
}

export function upsertRepo(db: EcoDb, facts: RepoFacts, now = new Date().toISOString()): void {
  stmt(
    db,
    `INSERT INTO repos (id, description, stars, forks, open_issues, language, license, topics,
       created_at, pushed_at, last_commit_at, contributors_count, ci, tests_count, issue_close_hours,
       archived, details_fetched_at, node_id, pkg_name, pkg_repo, last_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       description = excluded.description,
       stars = excluded.stars,
       forks = excluded.forks,
       open_issues = excluded.open_issues,
       language = excluded.language,
       license = excluded.license,
       topics = excluded.topics,
       created_at = excluded.created_at,
       pushed_at = excluded.pushed_at,
       last_commit_at = COALESCE(excluded.last_commit_at, repos.last_commit_at),
       contributors_count = COALESCE(excluded.contributors_count, repos.contributors_count),
       ci = COALESCE(excluded.ci, repos.ci),
       tests_count = COALESCE(excluded.tests_count, repos.tests_count),
       issue_close_hours = COALESCE(excluded.issue_close_hours, repos.issue_close_hours),
       archived = excluded.archived,
       details_fetched_at = COALESCE(excluded.details_fetched_at, repos.details_fetched_at),
       node_id = COALESCE(excluded.node_id, repos.node_id),
       pkg_name = COALESCE(excluded.pkg_name, repos.pkg_name),
       pkg_repo = COALESCE(excluded.pkg_repo, repos.pkg_repo),
       last_seen_at = excluded.last_seen_at,
       updated_at = excluded.updated_at`,
  ).run(
    normalizeRepoId(facts.id),
    facts.description,
    facts.stars,
    facts.forks,
    facts.openIssues,
    facts.language,
    facts.license,
    JSON.stringify(facts.topics),
    facts.createdAt,
    facts.pushedAt,
    facts.lastCommitAt,
    facts.contributors,
    facts.ci === null ? null : facts.ci ? 1 : 0,
    facts.testsCount,
    facts.issueCloseHours,
    facts.archived ? 1 : 0,
    null,
    facts.nodeId ?? null,
    facts.pkgName ?? null,
    facts.pkgRepository ?? null,
    now,
    now,
  );
}

export function upsertRepoDetails(db: EcoDb, facts: RepoFacts, now = new Date().toISOString()): void {
  upsertRepo(db, facts, now);
  db.raw.prepare('UPDATE repos SET details_fetched_at = ? WHERE id = ?').run(now, normalizeRepoId(facts.id));
}

export function getRepo(db: EcoDb, id: string): StoredRepo | null {
  const row = db.raw.prepare('SELECT * FROM repos WHERE id = ?').get(normalizeRepoId(id)) as RepoRow | undefined;
  return row ? toRepo(row) : null;
}

export function allRepos(db: EcoDb): StoredRepo[] {
  return (db.raw.prepare('SELECT * FROM repos ORDER BY stars DESC').all() as unknown as RepoRow[]).map(toRepo);
}

export function repoIds(db: EcoDb): string[] {
  return (db.raw.prepare('SELECT id FROM repos ORDER BY id').all() as { id: string }[]).map((row) => row.id);
}

export function repoCount(db: EcoDb): number {
  const row = db.raw.prepare('SELECT COUNT(*) AS n FROM repos').get() as { n: number } | undefined;
  return row?.n ?? 0;
}

export function writeSnapshot(db: EcoDb, snapshot: SnapshotWrite, now = new Date().toISOString()): void {
  stmt(
    db,
    `INSERT INTO snapshots (repo_id, scan_date, stars, npm_weekly, release_downloads, segment, segment_confidence, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_id, scan_date) DO UPDATE SET
       stars = excluded.stars,
       npm_weekly = excluded.npm_weekly,
       release_downloads = excluded.release_downloads,
       segment = excluded.segment,
       segment_confidence = excluded.segment_confidence`,
  ).run(
    normalizeRepoId(snapshot.repoId),
    snapshot.date,
    snapshot.stars,
    snapshot.npmWeekly,
    snapshot.releaseDownloads,
    snapshot.segment,
    snapshot.segmentConfidence,
    now,
  );
}

/** Event-style write: a snapshot row is only touched when one of its measured
 * columns actually changed, so unchanged repos cost a failed conflict check. */
export function writeSnapshotIfChanged(db: EcoDb, snapshot: SnapshotWrite, now = new Date().toISOString()): boolean {
  const result = stmt(
    db,
    `INSERT INTO snapshots (repo_id, scan_date, stars, npm_weekly, release_downloads, segment, segment_confidence, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_id, scan_date) DO UPDATE SET
       stars = excluded.stars,
       npm_weekly = excluded.npm_weekly,
       release_downloads = excluded.release_downloads,
       segment = excluded.segment,
       segment_confidence = excluded.segment_confidence
     WHERE excluded.stars IS NOT snapshots.stars
        OR IFNULL(excluded.npm_weekly, -1) IS NOT IFNULL(snapshots.npm_weekly, -1)
        OR IFNULL(excluded.release_downloads, -1) IS NOT IFNULL(snapshots.release_downloads, -1)
        OR excluded.segment IS NOT snapshots.segment
        OR IFNULL(excluded.segment_confidence, -1) IS NOT IFNULL(snapshots.segment_confidence, -1)`,
  ).run(
    normalizeRepoId(snapshot.repoId),
    snapshot.date,
    snapshot.stars,
    snapshot.npmWeekly,
    snapshot.releaseDownloads,
    snapshot.segment,
    snapshot.segmentConfidence,
    now,
  );
  return Number(result.changes) > 0;
}

/** Materialised current value per repo; read paths use this instead of scanning
 * every historical snapshot row. */
export function writeLatestSnapshot(db: EcoDb, snapshot: SnapshotWrite, now = new Date().toISOString()): void {
  stmt(
    db,
    `INSERT INTO latest_snapshots (repo_id, scan_date, stars, npm_weekly, release_downloads, segment, segment_confidence, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_id) DO UPDATE SET
       scan_date = excluded.scan_date,
       stars = excluded.stars,
       npm_weekly = excluded.npm_weekly,
       release_downloads = excluded.release_downloads,
       segment = excluded.segment,
       segment_confidence = excluded.segment_confidence,
       updated_at = excluded.updated_at`,
  ).run(
    normalizeRepoId(snapshot.repoId),
    snapshot.date,
    snapshot.stars,
    snapshot.npmWeekly,
    snapshot.releaseDownloads,
    snapshot.segment,
    snapshot.segmentConfidence,
    now,
  );
}

export function materializedSnapshotDate(db: EcoDb): string | null {
  const row = db.raw.prepare('SELECT MAX(scan_date) AS date FROM latest_snapshots').get() as { date: string | null } | undefined;
  return row?.date ?? null;
}

export function isMaterializedDate(db: EcoDb, date: string): boolean {
  const row = db.raw.prepare('SELECT 1 AS hit FROM latest_snapshots WHERE scan_date = ? LIMIT 1').get(date) as
    | { hit: number }
    | undefined;
  return row !== undefined;
}

interface SnapshotDbRow {
  id: number;
  repo_id: string;
  scan_date: string;
  stars: number;
  npm_weekly: number | null;
  release_downloads: number | null;
  segment: string;
  segment_confidence: number | null;
  created_at: string;
}

function toSnapshotRow(row: SnapshotDbRow): SnapshotRow {
  return {
    id: row.id,
    repoId: row.repo_id,
    date: row.scan_date,
    stars: row.stars,
    npmWeekly: row.npm_weekly,
    releaseDownloads: row.release_downloads,
    segment: row.segment,
    segmentConfidence: row.segment_confidence,
    createdAt: row.created_at,
  };
}

export function latestSnapshotRows(db: EcoDb): SnapshotRow[] {
  const date = materializedSnapshotDate(db);
  if (date === null) return [];
  const rows = db.raw
    .prepare(
      `SELECT 0 AS id, repo_id, scan_date, stars, npm_weekly, release_downloads, segment, segment_confidence,
         updated_at AS created_at
       FROM latest_snapshots WHERE scan_date = ? ORDER BY repo_id`,
    )
    .all(date) as unknown as SnapshotDbRow[];
  return rows.map(toSnapshotRow);
}

/** As-of read: every repo's most recent snapshot on or before `date`, so a day
 * that only wrote changed repos still yields a complete population. The
 * materialised date is served by its exact rows instead of the join. */
export function snapshotsAsOf(db: EcoDb, date: string): SnapshotRow[] {
  if (date === materializedSnapshotDate(db)) {
    const exact = db.raw.prepare('SELECT * FROM snapshots WHERE scan_date = ? ORDER BY repo_id').all(date) as unknown as SnapshotDbRow[];
    return exact.map(toSnapshotRow);
  }
  const rows = db.raw
    .prepare(
      `SELECT s.* FROM snapshots s
       JOIN (SELECT repo_id, MAX(scan_date) AS d FROM snapshots WHERE scan_date <= ? GROUP BY repo_id) x
         ON x.repo_id = s.repo_id AND x.d = s.scan_date
       ORDER BY s.repo_id`,
    )
    .all(date) as unknown as SnapshotDbRow[];
  return rows.map(toSnapshotRow);
}

export function snapshotDates(db: EcoDb): string[] {
  return (
    db.raw
      .prepare('SELECT scan_date FROM snapshots UNION SELECT scan_date FROM latest_snapshots ORDER BY scan_date')
      .all() as { scan_date: string }[]
  ).map((row) => row.scan_date);
}

export function latestSnapshotDate(db: EcoDb): string | null {
  const row = db.raw
    .prepare('SELECT MAX(scan_date) AS date FROM (SELECT scan_date FROM snapshots UNION SELECT scan_date FROM latest_snapshots)')
    .get() as { date: string | null } | undefined;
  return row?.date ?? null;
}

export function snapshotCount(db: EcoDb): number {
  const row = db.raw.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number } | undefined;
  return row?.n ?? 0;
}

export function snapshotsForDate(db: EcoDb, date: string): SnapshotRow[] {
  if (date === materializedSnapshotDate(db)) return latestSnapshotRows(db);
  return snapshotsAsOf(db, date);
}

export function previousSnapshotDate(db: EcoDb, date: string): string | null {
  const row = db.raw
    .prepare(
      `SELECT MAX(scan_date) AS date FROM (
         SELECT scan_date FROM snapshots WHERE scan_date < ?
         UNION SELECT scan_date FROM latest_snapshots WHERE scan_date < ?
       )`,
    )
    .get(date, date) as { date: string | null } | undefined;
  return row?.date ?? null;
}

/** Per-package window snapshot; keyed by scan date so historical package
 * identity survives later mapping rebuilds. */
export function writeSnapshotNpm(db: EcoDb, row: SnapshotNpmWrite): void {
  stmt(
    db,
    `INSERT INTO snapshot_npm (scan_date, repo_id, npm_name, range_start, range_end, weekly, prev, mapping_source, mapping_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scan_date, repo_id, npm_name) DO UPDATE SET
       range_start = excluded.range_start,
       range_end = excluded.range_end,
       weekly = excluded.weekly,
       prev = excluded.prev,
       mapping_source = excluded.mapping_source,
       mapping_version = excluded.mapping_version`,
  ).run(
    row.scanDate,
    normalizeRepoId(row.repoId),
    row.npmName,
    row.rangeStart,
    row.rangeEnd,
    row.weekly,
    row.prev,
    row.mappingSource,
    row.mappingVersion,
  );
}

export function snapshotNpmRows(db: EcoDb, scanDate: string): SnapshotNpmRow[] {
  const rows = db.raw
    .prepare(
      `SELECT scan_date, repo_id, npm_name, range_start, range_end, weekly, prev, mapping_source, mapping_version
       FROM snapshot_npm WHERE scan_date = ? ORDER BY repo_id, npm_name`,
    )
    .all(scanDate) as {
    scan_date: string;
    repo_id: string;
    npm_name: string;
    range_start: string;
    range_end: string;
    weekly: number | null;
    prev: number | null;
    mapping_source: SnapshotNpmRow['mappingSource'];
    mapping_version: string;
  }[];
  return rows.map((row) => ({
    scanDate: row.scan_date,
    repoId: row.repo_id,
    npmName: row.npm_name,
    rangeStart: row.range_start,
    rangeEnd: row.range_end,
    weekly: row.weekly,
    prev: row.prev,
    mappingSource: row.mapping_source,
    mappingVersion: row.mapping_version,
  }));
}

/** Replaces the unmatched/ambiguous diagnostics wholesale, matching the shape
 * the mapping stage computes each run. */
export function replaceMappingCandidates(
  db: EcoDb,
  unmatched: readonly string[],
  ambiguous: readonly { repoId: string; candidates: readonly string[] }[],
  now = new Date().toISOString(),
): void {
  transaction(db, () => {
    db.raw.prepare('DELETE FROM mapping_unmatched').run();
    db.raw.prepare('DELETE FROM mapping_ambiguous').run();
    const insertUnmatched = db.raw.prepare('INSERT OR REPLACE INTO mapping_unmatched (repo_id, updated_at) VALUES (?, ?)');
    for (const repoId of unmatched) insertUnmatched.run(normalizeRepoId(repoId), now);
    const insertAmbiguous = db.raw.prepare(
      'INSERT OR REPLACE INTO mapping_ambiguous (repo_id, candidate, updated_at) VALUES (?, ?, ?)',
    );
    for (const entry of ambiguous) {
      for (const candidate of entry.candidates) insertAmbiguous.run(normalizeRepoId(entry.repoId), candidate, now);
    }
  });
}

export function mappingUnmatchedRows(db: EcoDb): string[] {
  return (db.raw.prepare('SELECT repo_id FROM mapping_unmatched ORDER BY repo_id').all() as { repo_id: string }[]).map(
    (row) => row.repo_id,
  );
}

export function mappingAmbiguousRows(db: EcoDb): { repoId: string; candidates: string[] }[] {
  const rows = db.raw
    .prepare('SELECT repo_id, candidate FROM mapping_ambiguous ORDER BY repo_id, candidate')
    .all() as { repo_id: string; candidate: string }[];
  const grouped: { repoId: string; candidates: string[] }[] = [];
  for (const row of rows) {
    const last = grouped[grouped.length - 1];
    if (last && last.repoId === row.repo_id) last.candidates.push(row.candidate);
    else grouped.push({ repoId: row.repo_id, candidates: [row.candidate] });
  }
  return grouped;
}

export interface PruneSnapshotsResult {
  deleted: number;
  keptDates: string[];
  months: number;
}

/** Keeps the newest snapshot dates, rolls up every remaining month into
 * snapshot_monthly, and optionally compacts the file afterwards. */
export function pruneSnapshots(
  db: EcoDb,
  options: { keepDates?: number; vacuum?: boolean } = {},
): PruneSnapshotsResult {
  const requested = options.keepDates ?? 3;
  const keepCount = Math.max(1, Number.isFinite(requested) ? Math.trunc(requested) : 3);
  const allDates = (
    db.raw.prepare('SELECT DISTINCT scan_date FROM snapshots ORDER BY scan_date').all() as { scan_date: string }[]
  ).map((row) => row.scan_date);
  if (!allDates.length) return { deleted: 0, keptDates: [], months: 0 };
  const keptDates = allDates.slice(-keepCount);
  const now = new Date().toISOString();

  const result = transaction(db, () => {
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO snapshot_monthly (month, segment, repos, stars, weekly_downloads, updated_at)
         SELECT substr(scan_date, 1, 7) AS month, segment, COUNT(*) AS repos, SUM(stars) AS stars,
                SUM(COALESCE(npm_weekly, 0)) AS weekly_downloads, ? AS updated_at
         FROM snapshots GROUP BY month, segment`,
      )
      .run(now);
    const monthsRow = db.raw
      .prepare('SELECT COUNT(DISTINCT substr(scan_date, 1, 7)) AS n FROM snapshots')
      .get() as { n: number } | undefined;
    const placeholders = keptDates.map(() => '?').join(',');
    db.raw.prepare(`DELETE FROM snapshot_segments WHERE scan_date NOT IN (${placeholders})`).run(...keptDates);
    const removed = db.raw.prepare(`DELETE FROM snapshots WHERE scan_date NOT IN (${placeholders})`).run(...keptDates);
    return { deleted: Number(removed.changes), keptDates, months: monthsRow?.n ?? 0 };
  });

  if (options.vacuum) {
    try {
      db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // A live reader can keep the WAL busy; VACUUM still shrinks the file.
    }
    db.raw.exec('VACUUM');
    db.raw.exec('PRAGMA optimize');
  }
  return result;
}

/** Replaces a repo's labels without opening its own transaction so callers can
 * batch many repos into one commit. */
export function writeSegments(db: EcoDb, repoId: string, labels: SegmentLabel[], now = new Date().toISOString()): void {
  const id = normalizeRepoId(repoId);
  stmt(db, 'DELETE FROM repo_segments WHERE repo_id = ?').run(id);
  const insert = stmt(db, 'INSERT INTO repo_segments (repo_id, segment, confidence, source, updated_at) VALUES (?, ?, ?, ?, ?)');
  for (const label of labels) insert.run(id, label.segment, label.confidence, label.source, now);
}

export function replaceSegments(db: EcoDb, repoId: string, labels: SegmentLabel[], now = new Date().toISOString()): void {
  transaction(db, () => writeSegments(db, repoId, labels, now));
}

export function segmentsForRepo(db: EcoDb, repoId: string): SegmentLabel[] {
  const rows = db.raw
    .prepare('SELECT segment, confidence, source FROM repo_segments WHERE repo_id = ? ORDER BY confidence DESC, segment')
    .all(normalizeRepoId(repoId)) as { segment: string; confidence: number; source: SegmentLabel['source'] }[];
  return rows.map((row) => ({ segment: row.segment, confidence: row.confidence, source: row.source }));
}

export function allSegments(db: EcoDb): Map<string, SegmentLabel[]> {
  const rows = db.raw
    .prepare('SELECT repo_id, segment, confidence, source FROM repo_segments ORDER BY repo_id, confidence DESC')
    .all() as { repo_id: string; segment: string; confidence: number; source: SegmentLabel['source'] }[];
  const map = new Map<string, SegmentLabel[]>();
  for (const row of rows) {
    const list = map.get(row.repo_id) ?? [];
    list.push({ segment: row.segment, confidence: row.confidence, source: row.source });
    map.set(row.repo_id, list);
  }
  return map;
}

export function writeSnapshotSegments(db: EcoDb, repoId: string, date: string, labels: SegmentLabel[]): void {
  const insert = stmt(
    db,
    'INSERT OR REPLACE INTO snapshot_segments (repo_id, scan_date, segment, confidence) VALUES (?, ?, ?, ?)',
  );
  for (const label of labels) insert.run(normalizeRepoId(repoId), date, label.segment, label.confidence);
}

export function upsertNpmPackage(db: EcoDb, stat: NpmStat): void {
  db.raw
    .prepare(
      `INSERT INTO npm_packages (name, weekly_downloads, range_week, range_prev, growth_pct, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         weekly_downloads = excluded.weekly_downloads,
         range_week = excluded.range_week,
         range_prev = excluded.range_prev,
         growth_pct = excluded.growth_pct,
         fetched_at = excluded.fetched_at`,
    )
    .run(stat.name, stat.weekly, stat.weekly, stat.prev, stat.growthPct, stat.fetchedAt);
}

export function npmStat(db: EcoDb, name: string): NpmStat | null {
  const row = db.raw
    .prepare('SELECT name, weekly_downloads, range_week, range_prev, growth_pct, fetched_at FROM npm_packages WHERE name = ?')
    .get(name) as
    | {
        name: string;
        weekly_downloads: number;
        range_week: number | null;
        range_prev: number | null;
        growth_pct: number | null;
        fetched_at: string;
      }
    | undefined;
  if (!row) return null;
  return { name: row.name, weekly: row.weekly_downloads, prev: row.range_prev ?? 0, growthPct: row.growth_pct, fetchedAt: row.fetched_at };
}

export function npmCount(db: EcoDb): number {
  const row = db.raw.prepare('SELECT COUNT(*) AS n FROM npm_packages').get() as { n: number } | undefined;
  return row?.n ?? 0;
}

export function putMapping(db: EcoDb, row: MappingRow, now = new Date().toISOString()): void {
  db.raw
    .prepare(
      `INSERT INTO repo_npm_map (repo_id, npm_name, confidence, source, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(repo_id, npm_name) DO UPDATE SET
         confidence = excluded.confidence,
         source = excluded.source,
         updated_at = excluded.updated_at`,
    )
    .run(normalizeRepoId(row.repoId), row.npmName, row.confidence, row.source, now);
}

export function mappingsFor(db: EcoDb, repoId: string): MappingRow[] {
  const rows = db.raw
    .prepare('SELECT repo_id, npm_name, confidence, source FROM repo_npm_map WHERE repo_id = ? ORDER BY confidence DESC')
    .all(normalizeRepoId(repoId)) as { repo_id: string; npm_name: string; confidence: number; source: MappingRow['source'] }[];
  return rows.map((row) => ({ repoId: row.repo_id, npmName: row.npm_name, confidence: row.confidence, source: row.source }));
}

export function allMappings(db: EcoDb): MappingRow[] {
  const rows = db.raw.prepare('SELECT repo_id, npm_name, confidence, source FROM repo_npm_map').all() as {
    repo_id: string;
    npm_name: string;
    confidence: number;
    source: MappingRow['source'];
  }[];
  return rows.map((row) => ({ repoId: row.repo_id, npmName: row.npm_name, confidence: row.confidence, source: row.source }));
}

export function mappingCount(db: EcoDb): number {
  const row = db.raw.prepare('SELECT COUNT(*) AS n FROM repo_npm_map').get() as { n: number } | undefined;
  return row?.n ?? 0;
}

export function putOverride(db: EcoDb, repoId: string, segment: string, reason: string | null, now = new Date().toISOString()): void {
  db.raw
    .prepare(
      `INSERT INTO segment_overrides (repo_id, segment, reason, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(repo_id) DO UPDATE SET segment = excluded.segment, reason = excluded.reason, updated_at = excluded.updated_at`,
    )
    .run(normalizeRepoId(repoId), segment, reason, now);
}

export function overrides(db: EcoDb): Map<string, { segment: string; reason: string | null }> {
  const rows = db.raw.prepare('SELECT repo_id, segment, reason FROM segment_overrides').all() as {
    repo_id: string;
    segment: string;
    reason: string | null;
  }[];
  return new Map(rows.map((row) => [row.repo_id, { segment: row.segment, reason: row.reason }]));
}

export function deleteOverride(db: EcoDb, repoId: string): void {
  db.raw.prepare('DELETE FROM segment_overrides WHERE repo_id = ?').run(normalizeRepoId(repoId));
}

export function startScan(db: EcoDb, scanDate: string, now = new Date().toISOString()): number {
  const result = db.raw
    .prepare('INSERT INTO scans (scan_date, repo_count, duration_ms, status, error, stage, checkpoint, created_at) VALUES (?, 0, 0, ?, NULL, ?, ?, ?)')
    .run(scanDate, 'partial', 'start', '{}', now);
  return Number(result.lastInsertRowid);
}

export function updateScan(
  db: EcoDb,
  scanId: number,
  patch: { stage?: string; checkpoint?: Record<string, unknown>; repoCount?: number },
): void {
  const current = db.raw.prepare('SELECT stage, checkpoint, repo_count FROM scans WHERE id = ?').get(scanId) as
    | { stage: string; checkpoint: string; repo_count: number }
    | undefined;
  if (!current) return;
  db.raw
    .prepare('UPDATE scans SET stage = ?, checkpoint = ?, repo_count = ? WHERE id = ?')
    .run(
      patch.stage ?? current.stage,
      patch.checkpoint ? JSON.stringify(patch.checkpoint) : current.checkpoint,
      patch.repoCount ?? current.repo_count,
      scanId,
    );
}

export function finishScan(
  db: EcoDb,
  scanId: number,
  status: ScanStatus,
  repoCount: number,
  durationMs: number,
  error: string | null,
): void {
  db.raw
    .prepare('UPDATE scans SET status = ?, repo_count = ?, duration_ms = ?, error = ?, stage = ? WHERE id = ?')
    .run(status, repoCount, durationMs, error, 'done', scanId);
}

/** Errors are aggregated only when metadata is supplied: without a unique
 * index over (scan, stage, message) a duplicate row is safer than failing the
 * INSERT on databases that already contain legacy duplicates. */
export function recordScanError(
  db: EcoDb,
  scanId: number,
  stage: string,
  message: string,
  now = new Date().toISOString(),
  meta?: { host?: string | null; status?: number | null; kind?: string | null },
): void {
  const text = message.slice(0, 2000);
  if (!meta) {
    db.raw
      .prepare('INSERT INTO scan_errors (scan_id, stage, message, created_at) VALUES (?, ?, ?, ?)')
      .run(scanId, stage, text, now);
    return;
  }
  const updated = db.raw
    .prepare('UPDATE scan_errors SET occurrences = occurrences + 1, created_at = ? WHERE scan_id = ? AND stage = ? AND message = ?')
    .run(now, scanId, stage, text);
  if (Number(updated.changes) > 0) return;
  db.raw
    .prepare(
      `INSERT INTO scan_errors (scan_id, stage, message, host, status, kind, occurrences, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(scanId, stage, text, meta.host ?? null, meta.status ?? null, meta.kind ?? null, now);
}

export function lastScan(db: EcoDb): ScanRecord | null {
  const row = db.raw.prepare('SELECT * FROM scans ORDER BY id DESC LIMIT 1').get() as ScanRow | undefined;
  return row ? toScan(row) : null;
}

interface ScanRow {
  id: number;
  scan_date: string;
  repo_count: number;
  duration_ms: number;
  status: ScanStatus;
  error: string | null;
  stage: string;
  checkpoint: string;
  created_at: string;
}

function toScan(row: ScanRow): ScanRecord {
  let checkpoint: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.checkpoint);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) checkpoint = parsed as Record<string, unknown>;
  } catch {
    checkpoint = {};
  }
  return {
    id: row.id,
    scanDate: row.scan_date,
    repoCount: row.repo_count,
    durationMs: row.duration_ms,
    status: row.status,
    error: row.error,
    stage: row.stage,
    checkpoint,
    createdAt: row.created_at,
  };
}

export function scanById(db: EcoDb, id: number): ScanRecord | null {
  const row = db.raw.prepare('SELECT * FROM scans WHERE id = ?').get(id) as ScanRow | undefined;
  return row ? toScan(row) : null;
}

export function getReleaseCache(
  db: EcoDb,
  repoId: string,
): { downloads: number | null; etag: string | null; recentDownloads: number | null; fetchedAt: string } | null {
  const row = db.raw
    .prepare('SELECT downloads, etag, recent_downloads, fetched_at FROM release_cache WHERE repo_id = ?')
    .get(normalizeRepoId(repoId)) as
    | { downloads: number | null; etag: string | null; recent_downloads: number | null; fetched_at: string }
    | undefined;
  return row ? { downloads: row.downloads, etag: row.etag, recentDownloads: row.recent_downloads, fetchedAt: row.fetched_at } : null;
}

/** One query for the whole cache so the release stage does not SELECT per repo. */
export function releaseCaches(
  db: EcoDb,
): Map<string, { downloads: number | null; etag: string | null; recentDownloads: number | null; fetchedAt: string }> {
  const rows = db.raw.prepare('SELECT repo_id, downloads, etag, recent_downloads, fetched_at FROM release_cache').all() as {
    repo_id: string;
    downloads: number | null;
    etag: string | null;
    recent_downloads: number | null;
    fetched_at: string;
  }[];
  const map = new Map<string, { downloads: number | null; etag: string | null; recentDownloads: number | null; fetchedAt: string }>();
  for (const row of rows) {
    map.set(row.repo_id, {
      downloads: row.downloads,
      etag: row.etag,
      recentDownloads: row.recent_downloads,
      fetchedAt: row.fetched_at,
    });
  }
  return map;
}

export function putReleaseCache(
  db: EcoDb,
  repoId: string,
  downloads: number | null,
  etag: string | null,
  now = new Date().toISOString(),
  recentDownloads: number | null = null,
): void {
  db.raw
    .prepare(
      `INSERT INTO release_cache (repo_id, downloads, etag, recent_downloads, fetched_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(repo_id) DO UPDATE SET downloads = excluded.downloads, etag = excluded.etag,
         recent_downloads = COALESCE(excluded.recent_downloads, release_cache.recent_downloads),
         fetched_at = excluded.fetched_at`,
    )
    .run(normalizeRepoId(repoId), downloads, etag, recentDownloads, now);
}

export function getEtag(db: EcoDb, key: string): { etag: string; body: string | null; fetchedAt: string } | null {
  const row = db.raw.prepare('SELECT etag, body, fetched_at FROM etag_cache WHERE key = ?').get(key) as
    | { etag: string; body: string | null; fetched_at: string }
    | undefined;
  return row ? { etag: row.etag, body: row.body, fetchedAt: row.fetched_at } : null;
}

export function putEtag(db: EcoDb, key: string, etag: string, body: string | null, now = new Date().toISOString()): void {
  db.raw
    .prepare(
      `INSERT INTO etag_cache (key, etag, body, fetched_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET etag = excluded.etag, body = excluded.body, fetched_at = excluded.fetched_at`,
    )
    .run(key, etag, body, now);
}

export function recordAlert(
  db: EcoDb,
  ruleId: string,
  repoId: string,
  scanDate: string,
  payload: unknown,
  now = new Date().toISOString(),
): boolean {
  const result = db.raw
    .prepare(
      `INSERT INTO alert_events (rule_id, repo_id, scan_date, payload, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rule_id, repo_id, scan_date) DO NOTHING`,
    )
    .run(ruleId, normalizeRepoId(repoId), scanDate, JSON.stringify(payload), now);
  return Number(result.changes) > 0;
}

export function errorsByStage(db: EcoDb, scanId: number): ErrorsByStage {
  const rows = db.raw.prepare('SELECT stage, message FROM scan_errors WHERE scan_id = ? ORDER BY id').all(scanId) as {
    stage: string;
    message: string;
  }[];
  const out: ErrorsByStage = {};
  for (const row of rows) (out[row.stage] ??= []).push(row.message);
  return out;
}

export function health(db: EcoDb, dbPath: string): HealthReport {
  const recent = db.raw
    .prepare(
      `SELECT s.scan_date AS scanDate, e.stage AS stage, e.message AS message
       FROM scan_errors e JOIN scans s ON s.id = e.scan_id ORDER BY e.id DESC LIMIT 10`,
    )
    .all() as { scanDate: string; stage: string; message: string }[];
  const schema = db.raw.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number | null } | undefined;
  return {
    dbPath,
    schemaVersion: schema?.version ?? 0,
    repos: repoCount(db),
    snapshots: snapshotCount(db),
    npmPackages: npmCount(db),
    mappings: mappingCount(db),
    lastScan: lastScan(db),
    dates: snapshotDates(db),
    recentErrors: recent,
  };
}

export function meta(db: EcoDb, key: string): string | null {
  return getMeta(db, key);
}

export function setMetaValue(db: EcoDb, key: string, value: string): void {
  setMeta(db, key, value);
}

/** Migration-only insert: keeps richer v2 facts when they already exist. */
export function upsertLegacyRepo(db: EcoDb, repoId: string, date: string, stars: number, now = new Date().toISOString()): void {
  db.raw
    .prepare(
      `INSERT INTO repos (id, description, stars, forks, open_issues, topics, created_at, pushed_at, archived, updated_at)
       VALUES (?, '', ?, 0, 0, '[]', ?, ?, 0, ?)
       ON CONFLICT(id) DO UPDATE SET stars = MAX(repos.stars, excluded.stars)`,
    )
    .run(normalizeRepoId(repoId), stars, date, date, now);
}

/** Migration must never clobber a v2 snapshot taken the same day. */
export function writeSnapshotIfAbsent(db: EcoDb, snapshot: SnapshotWrite, now = new Date().toISOString()): boolean {
  const result = db.raw
    .prepare(
      `INSERT INTO snapshots (repo_id, scan_date, stars, npm_weekly, release_downloads, segment, segment_confidence, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_id, scan_date) DO NOTHING`,
    )
    .run(
      normalizeRepoId(snapshot.repoId),
      snapshot.date,
      snapshot.stars,
      snapshot.npmWeekly,
      snapshot.releaseDownloads,
      snapshot.segment,
      snapshot.segmentConfidence,
      now,
    );
  return Number(result.changes) > 0;
}

/** Replaces all mappings from the given sources in one transaction; manual and
 * registry rows are refreshed on every scan, heuristics are rebuilt from
 * scratch so a renamed package does not leave a stale pair behind. */
export function replaceMappings(db: EcoDb, rows: readonly MappingRow[], sources: readonly MappingRow['source'][]): void {
  transaction(db, () => {
    const placeholders = sources.map(() => '?').join(',');
    if (sources.length) db.raw.prepare(`DELETE FROM repo_npm_map WHERE source IN (${placeholders})`).run(...sources);
    for (const row of rows) putMapping(db, row);
  });
}

/** Non-destructive merge: keeps rows from sources that were not re-collected. */
export function upsertMappings(db: EcoDb, rows: readonly MappingRow[]): void {
  transaction(db, () => {
    const now = new Date().toISOString();
    for (const row of rows) putMapping(db, row, now);
  });
}

/** Drops low-confidence heuristic guesses; authoritative sources are untouched. */
export function pruneWeakHeuristics(db: EcoDb, floor = 0.85): number {
  const result = db.raw.prepare("DELETE FROM repo_npm_map WHERE source = 'heuristic' AND confidence < ?").run(floor);
  return Number(result.changes);
}

export function latestOpenScan(db: EcoDb, scanDate: string): ScanRecord | null {
  const row = db.raw
    .prepare("SELECT * FROM scans WHERE scan_date = ? AND status != 'ok' AND stage != 'done' ORDER BY id DESC LIMIT 1")
    .get(scanDate) as ScanRow | undefined;
  return row ? toScan(row) : null;
}

export interface ScanLockInfo {
  owner: string;
  pid: number;
  acquiredAt: string;
  heartbeatAt: string;
}

const DEFAULT_LOCK_TTL_MS = 30 * 60 * 1000;

interface ScanLockRow {
  owner: string;
  pid: number;
  acquired_at: string;
  heartbeat_at: string;
}

function readLockRow(db: EcoDb): ScanLockRow | undefined {
  return db.raw.prepare('SELECT owner, pid, acquired_at, heartbeat_at FROM scan_lock WHERE id = 1').get() as
    | ScanLockRow
    | undefined;
}

/** Takes the singleton scan lock, steals it when the heartbeat is stale, and
 * returns false instead of throwing when another process holds it. */
export function acquireScanLock(db: EcoDb, owner: string, pid: number, now = new Date(), ttlMs = DEFAULT_LOCK_TTL_MS): boolean {
  try {
    return transaction(db, () => {
      const row = readLockRow(db);
      const stamp = now.toISOString();
      if (!row) {
        db.raw
          .prepare('INSERT INTO scan_lock (id, owner, pid, acquired_at, heartbeat_at) VALUES (1, ?, ?, ?, ?)')
          .run(owner, pid, stamp, stamp);
        return true;
      }
      if (row.owner === owner) {
        db.raw.prepare('UPDATE scan_lock SET heartbeat_at = ? WHERE id = 1').run(stamp);
        return true;
      }
      const heartbeat = Date.parse(row.heartbeat_at);
      if (!Number.isFinite(heartbeat) || now.getTime() - heartbeat > ttlMs) {
        db.raw
          .prepare('UPDATE scan_lock SET owner = ?, pid = ?, acquired_at = ?, heartbeat_at = ? WHERE id = 1')
          .run(owner, pid, stamp, stamp);
        return true;
      }
      return false;
    });
  } catch {
    return false;
  }
}

/** Extends the heartbeat for the current owner; false when the lock is gone or
 * has already expired into another owner's hands. */
export function renewScanLock(db: EcoDb, owner: string, now = new Date(), ttlMs = DEFAULT_LOCK_TTL_MS): boolean {
  try {
    return transaction(db, () => {
      const row = readLockRow(db);
      if (!row || row.owner !== owner) return false;
      const heartbeat = Date.parse(row.heartbeat_at);
      if (!Number.isFinite(heartbeat) || now.getTime() - heartbeat > ttlMs) return false;
      db.raw.prepare('UPDATE scan_lock SET heartbeat_at = ? WHERE id = 1').run(now.toISOString());
      return true;
    });
  } catch {
    return false;
  }
}

export function releaseScanLock(db: EcoDb, owner: string): void {
  db.raw.prepare('DELETE FROM scan_lock WHERE id = 1 AND owner = ?').run(owner);
}

export function getScanLock(db: EcoDb): ScanLockInfo | null {
  const row = readLockRow(db);
  return row ? { owner: row.owner, pid: row.pid, acquiredAt: row.acquired_at, heartbeatAt: row.heartbeat_at } : null;
}

export interface ScanStageRecord {
  stage: string;
  startedAt: string;
  durationMs: number;
  requests: number;
  items: number;
  errors: number;
  rateLimitRemaining: number | null;
}

export function recordScanStage(db: EcoDb, scanId: number, record: ScanStageRecord): void {
  db.raw
    .prepare(
      `INSERT INTO scan_stages (scan_id, stage, started_at, duration_ms, requests, items, errors, rate_limit_remaining)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scan_id, stage) DO UPDATE SET
         started_at = excluded.started_at,
         duration_ms = excluded.duration_ms,
         requests = excluded.requests,
         items = excluded.items,
         errors = excluded.errors,
         rate_limit_remaining = excluded.rate_limit_remaining`,
    )
    .run(
      scanId,
      record.stage,
      record.startedAt,
      record.durationMs,
      record.requests,
      record.items,
      record.errors,
      record.rateLimitRemaining,
    );
}

export function scanStages(db: EcoDb, scanId: number): ScanStageRecord[] {
  const rows = db.raw
    .prepare(
      `SELECT stage, started_at, duration_ms, requests, items, errors, rate_limit_remaining
       FROM scan_stages WHERE scan_id = ? ORDER BY started_at, stage`,
    )
    .all(scanId) as {
    stage: string;
    started_at: string;
    duration_ms: number;
    requests: number;
    items: number;
    errors: number;
    rate_limit_remaining: number | null;
  }[];
  return rows.map((row) => ({
    stage: row.stage,
    startedAt: row.started_at,
    durationMs: row.duration_ms,
    requests: row.requests,
    items: row.items,
    errors: row.errors,
    rateLimitRemaining: row.rate_limit_remaining,
  }));
}

export interface HealthCheckResult {
  ok: boolean;
  problems: string[];
}

/** Read-only gate for `eco-core health --check`: never throws and never exits. */
export function healthCheck(db: EcoDb, options: { now?: Date; maxAgeHours?: number; lockTtlMs?: number } = {}): HealthCheckResult {
  const now = options.now ?? new Date();
  const maxAgeHours = options.maxAgeHours ?? 26;
  const lockTtlMs = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
  const problems: string[] = [];

  const scan = db.raw.prepare('SELECT created_at, status FROM scans ORDER BY id DESC LIMIT 1').get() as
    | { created_at: string; status: string }
    | undefined;
  if (!scan) {
    problems.push('no scans recorded');
  } else {
    const age = now.getTime() - Date.parse(scan.created_at);
    if (!Number.isFinite(age) || age > maxAgeHours * 3_600_000) problems.push(`last scan is older than ${maxAgeHours}h`);
    if (scan.status !== 'ok') problems.push(`last scan status is ${scan.status}`);
  }

  const lock = getScanLock(db);
  if (lock) {
    const heartbeat = Date.parse(lock.heartbeatAt);
    if (!Number.isFinite(heartbeat) || now.getTime() - heartbeat > lockTtlMs) problems.push('scan lock heartbeat is stale');
  }

  const corpus = db.raw.prepare("SELECT value FROM meta WHERE key = 'corpus-complete'").get() as { value: string } | undefined;
  if (corpus?.value === '0') problems.push('corpus-complete is 0');

  return { ok: problems.length === 0, problems };
}
