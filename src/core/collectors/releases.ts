/** Release collector: sums every asset download_count across ALL releases
 * (v1 only read the first 20). Page 1 is revalidated with ETag; pages beyond
 * it are cheap because release lists are small. */
import type { HttpClient } from '../http.ts';
import { githubHeaders } from '../http.ts';
import { asNumber, asString, isRecord, mapLimit } from '../util.ts';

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

export async function fetchReleaseDownloads(
  http: HttpClient,
  repoId: string,
  options: ReleaseOptions = {},
): Promise<ReleaseResult> {
  const perPage = Math.min(100, Math.max(1, options.perPage ?? 100));
  const maxPages = Math.max(1, options.maxPages ?? 10);
  let total = 0;
  let seen = 0;
  let etag: string | null = null;
  for (let page = 1; page <= maxPages; page++) {
    const url = `https://api.github.com/repos/${repoId}/releases?per_page=${perPage}&page=${page}`;
    const { data, result } = await http.json<unknown>(url, {
      headers: githubHeaders(options.token),
      ...(page === 1 && options.etag ? { etag: options.etag } : {}),
    });
    if (page === 1 && result.notModified) {
      return { downloads: null, etag: result.etag ?? options.etag ?? null, notModified: true, pages: 1 };
    }
    if (page === 1) etag = result.etag;
    if (!Array.isArray(data)) throw new Error(`unexpected releases payload for ${repoId}`);
    if (!data.length) break;
    for (const release of data) {
      if (!release || typeof release !== 'object') continue;
      const assets = (release as { assets?: unknown }).assets;
      if (!Array.isArray(assets)) continue;
      for (const asset of assets) {
        if (!asset || typeof asset !== 'object') continue;
        const count = asNumber((asset as { download_count?: unknown }).download_count);
        if (count !== null) {
          total += count;
          seen++;
        }
      }
    }
    if (data.length < perPage) break;
    if (page === maxPages) return { downloads: seen ? total : 0, etag, notModified: false, pages: page };
  }
  return { downloads: seen ? total : 0, etag, notModified: false, pages: maxPages };
}

export interface ReleaseBatchEntry {
  repoId: string;
  downloads: number | null;
  error: string | null;
}

export async function fetchReleaseBatch(
  http: HttpClient,
  repoIds: readonly string[],
  options: { token?: string; concurrency?: number; maxPages?: number; log?: (message: string) => void } = {},
): Promise<ReleaseBatchEntry[]> {
  const results = await mapLimit(repoIds, options.concurrency ?? 4, async (repoId) => {
    const result = await fetchReleaseDownloads(http, repoId, {
      ...(options.token ? { token: options.token } : {}),
      ...(options.maxPages ? { maxPages: options.maxPages } : {}),
    });
    return { repoId, downloads: result.downloads, error: null } satisfies ReleaseBatchEntry;
  });
  const out: ReleaseBatchEntry[] = [];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') out.push(result.value);
    else out.push({ repoId: repoIds[index] ?? '?', downloads: null, error: String(result.reason) });
  });
  options.log?.(`releases ${out.filter((entry) => entry.error === null).length}/${repoIds.length} ok`);
  return out;
}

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

const RECENT_RELEASES_QUERY = `
query EcoReleases($batch: [ID!]!, $releases: Int!, $assets: Int!) {
  nodes(ids: $batch) {
    ... on Repository {
      id
      releases(last: $releases) {
        nodes {
          releaseAssets(first: $assets) {
            totalCount
            nodes { downloadCount }
          }
        }
      }
    }
  }
}`;

interface GraphqlEnvelope {
  data?: Record<string, unknown> | null;
  errors?: { message?: string }[];
}

function graphqlHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const authorization = githubHeaders(token).Authorization;
  if (authorization) headers.Authorization = authorization;
  return headers;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchRecentReleasePage(
  http: HttpClient,
  token: string | undefined,
  ids: string[],
  releases: number,
  assets: number,
): Promise<Record<string, unknown>> {
  const { data } = await http.json<GraphqlEnvelope>('https://api.github.com/graphql', {
    method: 'POST',
    headers: graphqlHeaders(token),
    body: JSON.stringify({ query: RECENT_RELEASES_QUERY, variables: { batch: ids, releases, assets } }),
  });
  const payload = data?.data;
  if (!isRecord(payload)) {
    const message = (data?.errors ?? []).map((error) => String(error.message ?? 'graphql error')).join('; ');
    throw new Error(message || 'GraphQL returned no data');
  }
  return payload;
}

/** Sum the downloadCount of every returned asset across the most recent
 * `maxReleases` releases. `totalCount` is query-only: when it exceeds the
 * returned nodes we still add just what came back, matching the "recent
 * releases" window rather than the REST all-releases total. */
function sumRecentDownloads(repository: Record<string, unknown>): number {
  const releases = isRecord(repository.releases) && Array.isArray(repository.releases.nodes) ? repository.releases.nodes : [];
  let total = 0;
  for (const release of releases) {
    if (!isRecord(release)) continue;
    const assetNodes = isRecord(release.releaseAssets) && Array.isArray(release.releaseAssets.nodes) ? release.releaseAssets.nodes : [];
    for (const asset of assetNodes) {
      if (!isRecord(asset)) continue;
      const count = asNumber(asset.downloadCount);
      if (count !== null) total += count;
    }
  }
  return total;
}

/** Batch release downloads through the GraphQL `nodes(ids:)` API. One request
 * covers up to `batchSize` repos; a failed batch marks only its own repos with
 * an error and never rejects the whole call. Results keep the input order. */
export async function fetchRecentReleaseBatch(
  http: HttpClient,
  repos: readonly RepoNodeRef[],
  options: { token?: string; batchSize?: number; maxReleases?: number; maxAssetsPerRelease?: number; log?: (message: string) => void } = {},
): Promise<ReleaseRecentEntry[]> {
  const batchSize = Math.max(1, options.batchSize ?? 25);
  const maxReleases = Math.max(1, options.maxReleases ?? 20);
  const maxAssets = Math.max(1, options.maxAssetsPerRelease ?? 100);
  const out: ReleaseRecentEntry[] = [];
  for (let index = 0; index < repos.length; index += batchSize) {
    const batch = repos.slice(index, index + batchSize);
    const byNode = new Map<string, number>();
    let batchError: string | null = null;
    try {
      const data = await fetchRecentReleasePage(http, options.token, batch.map((repo) => repo.nodeId), maxReleases, maxAssets);
      const nodes = Array.isArray(data.nodes) ? data.nodes : [];
      for (const node of nodes) {
        if (!isRecord(node)) continue;
        const nodeId = asString(node.id);
        if (!nodeId) continue;
        byNode.set(nodeId, sumRecentDownloads(node));
      }
    } catch (error) {
      batchError = `release batch ${index / batchSize + 1}: ${errorText(error)}`;
    }
    let ok = 0;
    for (const repo of batch) {
      if (batchError !== null) {
        out.push({ repoId: repo.repoId, recentDownloads: null, error: batchError });
        continue;
      }
      const downloads = byNode.get(repo.nodeId);
      if (downloads === undefined) {
        out.push({ repoId: repo.repoId, recentDownloads: null, error: `missing repository node ${repo.nodeId}` });
        continue;
      }
      out.push({ repoId: repo.repoId, recentDownloads: downloads, error: null });
      ok++;
    }
    options.log?.(`releases.graphql batch=${index / batchSize + 1} ok=${ok}/${batch.length}`);
  }
  return out;
}
