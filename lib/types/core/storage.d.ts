import type { EcoDb } from './db.ts';
import type { ErrorsByStage, HealthReport, MappingRow, NpmStat, RepoFacts, ScanRecord, ScanStatus, SegmentLabel, SnapshotNpmRow, SnapshotNpmWrite, SnapshotRow, SnapshotWrite, StoredRepo } from './types.ts';
export declare function upsertRepo(db: EcoDb, facts: RepoFacts, now?: string): void;
export declare function upsertRepoDetails(db: EcoDb, facts: RepoFacts, now?: string): void;
export declare function getRepo(db: EcoDb, id: string): StoredRepo | null;
export declare function allRepos(db: EcoDb): StoredRepo[];
export declare function repoIds(db: EcoDb): string[];
export declare function repoCount(db: EcoDb): number;
export declare function writeSnapshot(db: EcoDb, snapshot: SnapshotWrite, now?: string): void;
/** Event-style write: a snapshot row is only touched when one of its measured
 * columns actually changed, so unchanged repos cost a failed conflict check. */
export declare function writeSnapshotIfChanged(db: EcoDb, snapshot: SnapshotWrite, now?: string): boolean;
/** Materialised current value per repo; read paths use this instead of scanning
 * every historical snapshot row. */
export declare function writeLatestSnapshot(db: EcoDb, snapshot: SnapshotWrite, now?: string): void;
export declare function materializedSnapshotDate(db: EcoDb): string | null;
export declare function isMaterializedDate(db: EcoDb, date: string): boolean;
export declare function latestSnapshotRows(db: EcoDb): SnapshotRow[];
/** As-of read: every repo's most recent snapshot on or before `date`, so a day
 * that only wrote changed repos still yields a complete population. The
 * materialised date is served by its exact rows instead of the join. */
export declare function snapshotsAsOf(db: EcoDb, date: string): SnapshotRow[];
export declare function snapshotDates(db: EcoDb): string[];
export declare function latestSnapshotDate(db: EcoDb): string | null;
export declare function snapshotCount(db: EcoDb): number;
export declare function snapshotsForDate(db: EcoDb, date: string): SnapshotRow[];
export declare function previousSnapshotDate(db: EcoDb, date: string): string | null;
/** Per-package window snapshot; keyed by scan date so historical package
 * identity survives later mapping rebuilds. */
export declare function writeSnapshotNpm(db: EcoDb, row: SnapshotNpmWrite): void;
export declare function snapshotNpmRows(db: EcoDb, scanDate: string): SnapshotNpmRow[];
/** Replaces the unmatched/ambiguous diagnostics wholesale, matching the shape
 * the mapping stage computes each run. */
export declare function replaceMappingCandidates(db: EcoDb, unmatched: readonly string[], ambiguous: readonly {
    repoId: string;
    candidates: readonly string[];
}[], now?: string): void;
export declare function mappingUnmatchedRows(db: EcoDb): string[];
export declare function mappingAmbiguousRows(db: EcoDb): {
    repoId: string;
    candidates: string[];
}[];
export interface PruneSnapshotsResult {
    deleted: number;
    keptDates: string[];
    months: number;
}
/** Keeps the newest snapshot dates, rolls up every remaining month into
 * snapshot_monthly, and optionally compacts the file afterwards. */
export declare function pruneSnapshots(db: EcoDb, options?: {
    keepDates?: number;
    vacuum?: boolean;
}): PruneSnapshotsResult;
/** Replaces a repo's labels without opening its own transaction so callers can
 * batch many repos into one commit. */
export declare function writeSegments(db: EcoDb, repoId: string, labels: SegmentLabel[], now?: string): void;
export declare function replaceSegments(db: EcoDb, repoId: string, labels: SegmentLabel[], now?: string): void;
export declare function segmentsForRepo(db: EcoDb, repoId: string): SegmentLabel[];
export declare function allSegments(db: EcoDb): Map<string, SegmentLabel[]>;
export declare function writeSnapshotSegments(db: EcoDb, repoId: string, date: string, labels: SegmentLabel[]): void;
export declare function upsertNpmPackage(db: EcoDb, stat: NpmStat): void;
export declare function npmStat(db: EcoDb, name: string): NpmStat | null;
export declare function npmCount(db: EcoDb): number;
export declare function putMapping(db: EcoDb, row: MappingRow, now?: string): void;
export declare function mappingsFor(db: EcoDb, repoId: string): MappingRow[];
export declare function allMappings(db: EcoDb): MappingRow[];
export declare function mappingCount(db: EcoDb): number;
export declare function putOverride(db: EcoDb, repoId: string, segment: string, reason: string | null, now?: string): void;
export declare function overrides(db: EcoDb): Map<string, {
    segment: string;
    reason: string | null;
}>;
export declare function deleteOverride(db: EcoDb, repoId: string): void;
export declare function startScan(db: EcoDb, scanDate: string, now?: string): number;
export declare function updateScan(db: EcoDb, scanId: number, patch: {
    stage?: string;
    checkpoint?: Record<string, unknown>;
    repoCount?: number;
}): void;
export declare function finishScan(db: EcoDb, scanId: number, status: ScanStatus, repoCount: number, durationMs: number, error: string | null): void;
/** Errors are aggregated only when metadata is supplied: without a unique
 * index over (scan, stage, message) a duplicate row is safer than failing the
 * INSERT on databases that already contain legacy duplicates. */
export declare function recordScanError(db: EcoDb, scanId: number, stage: string, message: string, now?: string, meta?: {
    host?: string | null;
    status?: number | null;
    kind?: string | null;
}): void;
export declare function lastScan(db: EcoDb): ScanRecord | null;
export declare function scanById(db: EcoDb, id: number): ScanRecord | null;
export declare function getReleaseCache(db: EcoDb, repoId: string): {
    downloads: number | null;
    etag: string | null;
    recentDownloads: number | null;
    fetchedAt: string;
} | null;
/** One query for the whole cache so the release stage does not SELECT per repo. */
export declare function releaseCaches(db: EcoDb): Map<string, {
    downloads: number | null;
    etag: string | null;
    recentDownloads: number | null;
    fetchedAt: string;
}>;
export declare function putReleaseCache(db: EcoDb, repoId: string, downloads: number | null, etag: string | null, now?: string, recentDownloads?: number | null): void;
export declare function getEtag(db: EcoDb, key: string): {
    etag: string;
    body: string | null;
    fetchedAt: string;
} | null;
export declare function putEtag(db: EcoDb, key: string, etag: string, body: string | null, now?: string): void;
export declare function recordAlert(db: EcoDb, ruleId: string, repoId: string, scanDate: string, payload: unknown, now?: string): boolean;
export declare function errorsByStage(db: EcoDb, scanId: number): ErrorsByStage;
export declare function health(db: EcoDb, dbPath: string): HealthReport;
export declare function meta(db: EcoDb, key: string): string | null;
export declare function setMetaValue(db: EcoDb, key: string, value: string): void;
/** Migration-only insert: keeps richer v2 facts when they already exist. */
export declare function upsertLegacyRepo(db: EcoDb, repoId: string, date: string, stars: number, now?: string): void;
/** Migration must never clobber a v2 snapshot taken the same day. */
export declare function writeSnapshotIfAbsent(db: EcoDb, snapshot: SnapshotWrite, now?: string): boolean;
/** Replaces all mappings from the given sources in one transaction; manual and
 * registry rows are refreshed on every scan, heuristics are rebuilt from
 * scratch so a renamed package does not leave a stale pair behind. */
export declare function replaceMappings(db: EcoDb, rows: readonly MappingRow[], sources: readonly MappingRow['source'][]): void;
/** Non-destructive merge: keeps rows from sources that were not re-collected. */
export declare function upsertMappings(db: EcoDb, rows: readonly MappingRow[]): void;
/** Drops low-confidence heuristic guesses; authoritative sources are untouched. */
export declare function pruneWeakHeuristics(db: EcoDb, floor?: number): number;
export declare function latestOpenScan(db: EcoDb, scanDate: string): ScanRecord | null;
export interface ScanLockInfo {
    owner: string;
    pid: number;
    acquiredAt: string;
    heartbeatAt: string;
}
/** Takes the singleton scan lock, steals it when the heartbeat is stale, and
 * returns false instead of throwing when another process holds it. */
export declare function acquireScanLock(db: EcoDb, owner: string, pid: number, now?: Date, ttlMs?: number): boolean;
/** Extends the heartbeat for the current owner; false when the lock is gone or
 * has already expired into another owner's hands. */
export declare function renewScanLock(db: EcoDb, owner: string, now?: Date, ttlMs?: number): boolean;
export declare function releaseScanLock(db: EcoDb, owner: string): void;
export declare function getScanLock(db: EcoDb): ScanLockInfo | null;
export interface ScanStageRecord {
    stage: string;
    startedAt: string;
    durationMs: number;
    requests: number;
    items: number;
    errors: number;
    rateLimitRemaining: number | null;
}
export declare function recordScanStage(db: EcoDb, scanId: number, record: ScanStageRecord): void;
export declare function scanStages(db: EcoDb, scanId: number): ScanStageRecord[];
export interface HealthCheckResult {
    ok: boolean;
    problems: string[];
}
/** Read-only gate for `eco-core health --check`: never throws and never exits. */
export declare function healthCheck(db: EcoDb, options?: {
    now?: Date;
    maxAgeHours?: number;
    lockTtlMs?: number;
}): HealthCheckResult;
//# sourceMappingURL=storage.d.ts.map