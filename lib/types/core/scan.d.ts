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
export declare function runScan(db: EcoDb, options?: ScanOptions): Promise<ScanReport>;
/** Human summary used by the command surface and the tool's text render. */
export declare function renderScanReport(report: ScanReport): string;
//# sourceMappingURL=scan.d.ts.map