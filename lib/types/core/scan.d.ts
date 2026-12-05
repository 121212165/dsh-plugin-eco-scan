import type { EcoDb } from './db.ts';
import type { HttpClient } from './http.ts';
import { type EcoPaths } from './defaults.ts';
import { type ScanStageRecord } from './storage.ts';
import type { OverviewRow, ScanStatus, TopRow } from './types.ts';
export interface ScanOptions {
    token?: string | undefined;
    dataDir?: string | undefined;
    now?: Date;
    http?: HttpClient;
    log?: (message: string) => void;
    resume?: boolean;
    /** `full` refreshes the whole corpus; `incremental` refreshes only repos
     * pushed/created since `since` and discovers newly created ones. */
    mode?: 'full' | 'incremental';
    /** Look-back window for incremental mode (`1d`, `2w`, `2026-01-01`). */
    since?: string;
    /** Minimum age before a mapped package's download stats are fetched again.
     * Defaults to 168h for incremental scans and 0 (always) for full scans. */
    downloadTtlHours?: number;
    /** TTL for the DB-backed npm search page cache; 0 disables it. */
    searchCacheTtlHours?: number;
    maxRepos?: number;
    releaseBudget?: number;
    detailsTtlHours?: number;
    releaseTtlHours?: number;
    skipReleases?: boolean;
    /** Run release downloads inside the main scan. Off by default: releases are
     * fetched as their own task (`runReleases` / `eco-core releases`). */
    withReleases?: boolean;
    /** Singleton lock owner; defaults to `<pid>:<date>:<random>`. */
    lockOwner?: string;
    lockTtlMs?: number;
    awesomePath?: string | null;
    manualMappingText?: string;
    restPacingMs?: number;
    topN?: number;
}
export interface ScanReport {
    scanId: number;
    date: string;
    status: ScanStatus;
    mode: 'full' | 'incremental';
    durationMs: number;
    resumed: boolean;
    repos: number;
    npmPackages: number;
    mappings: number;
    unmatched: number;
    ambiguous: number;
    corpusComplete: boolean;
    via: string;
    coverage: {
        repos: number;
        mapped: number;
        withWeekly: number;
        withReleases: number;
    };
    errors: string[];
    segments: OverviewRow[];
    top: TopRow[];
    paths: EcoPaths;
    stages: ScanStageRecord[];
}
export interface ReleaseRunOptions {
    token?: string;
    now?: Date;
    http?: HttpClient;
    log?: (message: string) => void;
    budget?: number;
    ttlHours?: number;
    scope?: 'mapped' | 'all';
    batchSize?: number;
    useGraphql?: boolean;
}
export interface ReleaseRunReport {
    scope: 'mapped' | 'all';
    candidates: number;
    refreshed: number;
    failed: number;
    via: 'graphql' | 'rest' | 'mixed' | 'none';
    errors: string[];
}
/** Standalone release refresh. Mapped repos prefer the GraphQL `nodes(ids:)`
 * batch (one request per 25 repos); the rest fall back to REST so an old ETag
 * can still turn into a 304. The cached REST total is preserved when the
 * GraphQL path only rewrites the recent-downloads column. */
export declare function runReleases(db: EcoDb, options?: ReleaseRunOptions): Promise<ReleaseRunReport>;
/** Resolve a `--since` argument. Bare day/week counts are relative to `now`;
 * a calendar date is anchored at UTC midnight; anything else is parsed as a
 * date and rejected when invalid. */
export declare function resolveSince(value: string | undefined, now: Date): string;
export declare function runScan(db: EcoDb, options?: ScanOptions): Promise<ScanReport>;
/** Options for the standalone incremental discovery task. */
export interface DiscoverOptions {
    token?: string;
    now?: Date;
    http?: HttpClient;
    log?: (message: string) => void;
    since?: string;
    maxRepos?: number;
    lockOwner?: string;
    lockTtlMs?: number;
}
export interface DiscoverReport {
    from: string;
    to: string;
    found: number;
    added: number;
    updated: number;
    complete: boolean;
    via: string;
    errors: string[];
}
/** Standalone incremental discovery: search for repos created since the
 * corpus watermark, upsert them, then advance the watermark. It runs under the
 * same singleton scan lock as `runScan` so cron and the plugin cannot write at
 * the same time. */
export declare function runDiscover(db: EcoDb, options?: DiscoverOptions): Promise<DiscoverReport>;
/** Human summary used by the command surface and the tool's text render. */
export declare function renderScanReport(report: ScanReport): string;
//# sourceMappingURL=scan.d.ts.map