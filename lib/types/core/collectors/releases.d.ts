/** Release collector: sums every asset download_count across ALL releases
 * (v1 only read the first 20). Page 1 is revalidated with ETag; pages beyond
 * it are cheap because release lists are small. */
import type { HttpClient } from '../http.ts';
export interface ReleaseOptions {
    token?: string;
    etag?: string | null;
    maxPages?: number;
    perPage?: number;
}
export interface ReleaseResult {
    downloads: number | null;
    etag: string | null;
    notModified: boolean;
    pages: number;
    error?: string;
}
export declare function fetchReleaseDownloads(http: HttpClient, repoId: string, options?: ReleaseOptions): Promise<ReleaseResult>;
export interface ReleaseBatchEntry {
    repoId: string;
    downloads: number | null;
    error: string | null;
}
export declare function fetchReleaseBatch(http: HttpClient, repoIds: readonly string[], options?: {
    token?: string;
    concurrency?: number;
    maxPages?: number;
    log?: (message: string) => void;
}): Promise<ReleaseBatchEntry[]>;
/** A repo plus its GraphQL node id: node ids are what `nodes(ids:)` needs. */
export interface RepoNodeRef {
    repoId: string;
    nodeId: string;
}
export interface ReleaseRecentEntry {
    repoId: string;
    recentDownloads: number | null;
    error: string | null;
}
/** Batch release downloads through the GraphQL `nodes(ids:)` API. One request
 * covers up to `batchSize` repos; a failed batch marks only its own repos with
 * an error and never rejects the whole call. Results keep the input order. */
export declare function fetchRecentReleaseBatch(http: HttpClient, repos: readonly RepoNodeRef[], options?: {
    token?: string;
    batchSize?: number;
    maxReleases?: number;
    maxAssetsPerRelease?: number;
    log?: (message: string) => void;
}): Promise<ReleaseRecentEntry[]>;
//# sourceMappingURL=releases.d.ts.map