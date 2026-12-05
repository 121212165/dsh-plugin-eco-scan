/** Scan orchestration: corpus → details → npm → mapping → releases → snapshot.
 * Each stage is isolated so one dead source degrades that metric instead of the
 * run; every repo's snapshot is upserted immediately, so a crash leaves a
 * resumable, internally consistent database. A singleton scan lock keeps cron,
 * the built-in scheduler and manual runs from writing at the same time. */
import { existsSync, readFileSync } from 'node:fs';
import type { EcoDb } from './db.ts';
import { transaction } from './db.ts';
import type { HttpClient } from './http.ts';
import { HttpClient as HttpClientImpl } from './http.ts';
import { fetchCorpus, enrichDetails, errorText, refreshReposByIds, type CorpusResult } from './collectors/github.ts';
import { downloadWindows, fetchDownloadStats, searchPackages } from './collectors/npm.ts';
import { fetchRecentReleaseBatch, fetchReleaseDownloads } from './collectors/releases.ts';
import { buildMappingsIndexed, packageJsonMappings, parseAwesomeReadme, parseManualMapping, type MappingPair } from './mapping.ts';
import { SegmentBook, applyOverride } from './segmentation.ts';
import { ecoPaths, ensureDefaultFiles, type EcoPaths } from './defaults.ts';
import {
  acquireScanLock,
  allMappings,
  allRepos,
  finishScan,
  getEtag,
  getRepo,
  latestOpenScan,
  meta as readMeta,
  overrides as loadOverrides,
  pruneWeakHeuristics,
  putEtag,
  putReleaseCache,
  recordScanError,
  recordScanStage,
  releaseCaches,
  releaseScanLock,
  renewScanLock,
  replaceMappingCandidates,
  replaceMappings,
  startScan,
  updateScan,
  upsertMappings,
  upsertNpmPackage,
  upsertRepo,
  upsertRepoDetails,
  writeLatestSnapshot,
  writeSegments,
  writeSnapshotIfChanged,
  writeSnapshotNpm,
  writeSnapshotSegments,
  setMetaValue,
  type ScanStageRecord,
} from './storage.ts';
import type { OverviewRow, RepoFacts, ScanStatus, TopRow } from './types.ts';
import { mapLimit, round, todayUtc } from './util.ts';
import { coverage, overview, topRows } from './queries.ts';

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
  coverage: { repos: number; mapped: number; withWeekly: number; withReleases: number };
  errors: string[];
  segments: OverviewRow[];
  top: TopRow[];
  paths: EcoPaths;
  stages: ScanStageRecord[];
}

const STAGES = ['corpus', 'refresh', 'details', 'npm', 'releases', 'snapshot'] as const;
type Stage = (typeof STAGES)[number];

interface ScanErrorMeta {
  host: string | null;
  status: number | null;
  kind: string | null;
}

/** Best-effort error classification so scan_errors can be grouped instead of
 * only read as truncated text. */
function inferErrorMeta(error: unknown): ScanErrorMeta | undefined {
  const message = errorText(error);
  const status = /\bHTTP (\d{3})\b/.exec(message)?.[1];
  const host =
    /https?:\/\/([^/\s:"']+)/.exec(message)?.[1] ?? /circuit open for ([^\s—]+)/.exec(message)?.[1] ?? null;
  if (!status && !host) return undefined;
  return { host, status: status ? Number(status) : null, kind: 'http' };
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

interface ReleaseCandidateRow {
  id: string;
  nodeId: string | null;
  stars: number;
}

/** Standalone release refresh. Mapped repos prefer the GraphQL `nodes(ids:)`
 * batch (one request per 25 repos); the rest fall back to REST so an old ETag
 * can still turn into a 304. The cached REST total is preserved when the
 * GraphQL path only rewrites the recent-downloads column. */
export async function runReleases(db: EcoDb, options: ReleaseRunOptions = {}): Promise<ReleaseRunReport> {
  const now = options.now ?? new Date();
  const log = options.log ?? (() => {});
  const scope = options.scope ?? 'mapped';
  const ttlMs = (options.ttlHours ?? 168) * 3_600_000;
  const budget = Math.max(0, options.budget ?? (scope === 'mapped' ? 2000 : 250));
  const batchSize = Math.max(1, options.batchSize ?? 25);
  const http = options.http ?? new HttpClientImpl();
  const caches = releaseCaches(db);
  const rows = (
    scope === 'mapped'
      ? db.raw
          .prepare(
            `SELECT r.id AS id, r.node_id AS nodeId, r.stars AS stars
             FROM repos r JOIN repo_npm_map m ON m.repo_id = r.id
             WHERE r.archived = 0 GROUP BY r.id ORDER BY r.stars DESC`,
          )
          .all()
      : db.raw.prepare('SELECT id AS id, node_id AS nodeId, stars AS stars FROM repos WHERE archived = 0 ORDER BY stars DESC').all()
  ) as unknown as ReleaseCandidateRow[];
  const candidates = rows
    .filter((row) => {
      const cache = caches.get(row.id);
      return !cache || now.getTime() - Date.parse(cache.fetchedAt) > ttlMs;
    })
    .slice(0, budget);

  const report: ReleaseRunReport = { scope, candidates: candidates.length, refreshed: 0, failed: 0, via: 'none', errors: [] };
  const useGraphql = options.useGraphql !== false && Boolean(options.token);
  const graphqlRepos = useGraphql
    ? candidates.filter((row): row is ReleaseCandidateRow & { nodeId: string } => Boolean(row.nodeId)).map((row) => ({ repoId: row.id, nodeId: row.nodeId }))
    : [];
  const restRepos = candidates.filter((row) => !useGraphql || !row.nodeId);
  let usedGraphql = false;
  let usedRest = false;

  if (graphqlRepos.length) {
    usedGraphql = true;
    const entries = await fetchRecentReleaseBatch(http, graphqlRepos, {
      ...(options.token ? { token: options.token } : {}),
      batchSize,
      log,
    });
    for (const entry of entries) {
      if (entry.error !== null) {
        report.failed++;
        report.errors.push(entry.error);
        continue;
      }
      const cache = caches.get(entry.repoId);
      putReleaseCache(db, entry.repoId, cache?.downloads ?? null, cache?.etag ?? null, now.toISOString(), entry.recentDownloads);
      report.refreshed++;
    }
  }

  if (restRepos.length) {
    usedRest = true;
    const results = await mapLimit(restRepos, 3, async (repo) => {
      const cache = caches.get(repo.id);
      const result = await fetchReleaseDownloads(http, repo.id, {
        ...(options.token ? { token: options.token } : {}),
        ...(cache?.etag ? { etag: cache.etag } : {}),
      });
      if (result.notModified) {
        putReleaseCache(db, repo.id, cache?.downloads ?? null, cache?.etag ?? null, now.toISOString());
      } else {
        putReleaseCache(db, repo.id, result.downloads, result.etag, now.toISOString());
      }
      return repo.id;
    });
    for (const result of results) {
      if (result.status === 'fulfilled') report.refreshed++;
      else {
        report.failed++;
        report.errors.push(errorText(result.reason));
      }
    }
  }

  report.via = usedGraphql && usedRest ? 'mixed' : usedGraphql ? 'graphql' : usedRest ? 'rest' : 'none';
  report.errors = report.errors.slice(0, 20);
  log(
    `releases: scope=${report.scope} ${report.refreshed}/${report.candidates} refreshed via ${report.via}${report.failed ? `, ${report.failed} failed` : ''}`,
  );
  return report;
}

/** Resolve a `--since` argument. Bare day/week counts are relative to `now`;
 * a calendar date is anchored at UTC midnight; anything else is parsed as a
 * date and rejected when invalid. */
export function resolveSince(value: string | undefined, now: Date): string {
  if (value === undefined) return new Date(now.getTime() - 86_400_000).toISOString();
  const days = /^(\d+)d$/.exec(value);
  if (days) return new Date(now.getTime() - Number(days[1]) * 86_400_000).toISOString();
  const weeks = /^(\d+)w$/.exec(value);
  if (weeks) return new Date(now.getTime() - Number(weeks[1]) * 7 * 86_400_000).toISOString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00.000Z`;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`invalid --since: ${value}`);
  return parsed.toISOString();
}

export async function runScan(db: EcoDb, options: ScanOptions = {}): Promise<ScanReport> {
  const now = options.now ?? new Date();
  const date = todayUtc(now);
  const mode = options.mode ?? 'full';
  const log = options.log ?? (() => {});
  const paths = ecoPaths(options.dataDir);
  ensureDefaultFiles(paths);
  const http = options.http ?? new HttpClientImpl();
  const startedAt = Date.now();
  const owner = options.lockOwner ?? `${process.pid}:${date}:${Math.random().toString(36).slice(2, 10)}`;

  const failedReport = (message: string, resumed = false): ScanReport => ({
    scanId: 0,
    date,
    status: 'failed',
    mode,
    durationMs: Date.now() - startedAt,
    resumed,
    repos: 0,
    npmPackages: 0,
    mappings: 0,
    unmatched: 0,
    ambiguous: 0,
    corpusComplete: false,
    via: 'none',
    coverage: { repos: 0, mapped: 0, withWeekly: 0, withReleases: 0 },
    errors: [message],
    segments: [],
    top: [],
    paths,
    stages: [],
  });

  if (!acquireScanLock(db, owner, process.pid, now, options.lockTtlMs)) {
    log('scan: another scan is running (lock held)');
    return failedReport('scan: another scan is running (lock held)');
  }

  try {
    const pending = options.resume ? latestOpenScan(db, date) : null;
    const scanId = pending ? pending.id : startScan(db, date, now.toISOString());
    const done = new Set<string>(Array.isArray(pending?.checkpoint.done) ? (pending.checkpoint.done as string[]) : []);
    const persistedErrors = pending
      ? (db.raw.prepare('SELECT message FROM scan_errors WHERE scan_id = ? ORDER BY id').all(scanId) as { message: string }[])
      : [];
    const errors = persistedErrors.map((row) => row.message);
    const stageRecords: ScanStageRecord[] = [];
    const markDone = (stage: Stage): void => {
      done.add(stage);
      updateScan(db, scanId, { stage, checkpoint: { done: [...done], date } });
    };
    const fail = (stage: Stage, error: unknown): void => {
      const message = `${stage}: ${errorText(error)}`;
      errors.push(message);
      recordScanError(db, scanId, stage, message, now.toISOString(), inferErrorMeta(error));
      log(message);
    };
    /** Times one executed stage, records its request/error delta and renews the
     * lock so a long scan cannot lose it to the 30 min stale threshold. */
    const trackStage = async (name: Stage, items: () => number, work: () => Promise<void>): Promise<void> => {
      const stageStartedAt = new Date();
      const beforeRequests = http.requestStats().requests;
      const beforeErrors = errors.length;
      try {
        await work();
      } finally {
        const stats = http.requestStats();
        const record: ScanStageRecord = {
          stage: name,
          startedAt: stageStartedAt.toISOString(),
          durationMs: Date.now() - stageStartedAt.getTime(),
          requests: Math.max(0, stats.requests - beforeRequests),
          items: Math.max(0, items()),
          errors: Math.max(0, errors.length - beforeErrors),
          rateLimitRemaining: stats.rateLimitRemaining,
        };
        stageRecords.push(record);
        recordScanStage(db, scanId, record);
        renewScanLock(db, owner, new Date(), options.lockTtlMs);
      }
    };

    // ---- corpus / incremental refresh --------------------------------------
    // Held in an object so the assignment inside the async stage is visible to
    // the report built further down.
    const corpusRef: { value: CorpusResult | null } = { value: null };
    if (mode === 'incremental') {
      if (!done.has('refresh')) {
        let refreshed = 0;
        await trackStage('refresh', () => refreshed, async () => {
          try {
            const sinceIso = resolveSince(options.since, now);
            const sinceDate = sinceIso.slice(0, 10);
            const limit = options.maxRepos ? ` LIMIT ${Math.max(0, Math.trunc(options.maxRepos))}` : '';
            const candidates = db.raw
              .prepare(
                `SELECT id, node_id AS nodeId FROM repos
                 WHERE archived = 0 AND (pushed_at >= ? OR created_at >= ?)
                 ORDER BY stars DESC${limit}`,
              )
              .all(sinceIso, sinceDate) as { id: string; nodeId: string | null }[];
            const withNode = candidates.filter((row): row is { id: string; nodeId: string } => Boolean(row.nodeId));
            if (withNode.length) {
              const refresh = await refreshReposByIds(
                http,
                withNode.map((row) => ({ id: row.id, nodeId: row.nodeId })),
                { ...(options.token ? { token: options.token } : {}), log, detailBatchSize: 100 },
              );
              for (const facts of refresh.repos) upsertRepoDetails(db, facts, now.toISOString());
              refreshed = refresh.repos.length;
              for (const message of refresh.errors) fail('refresh', message);
            }

            // Incremental discovery: only repos created inside the window.
            const discovery = await fetchCorpus(http, {
              ...(options.token ? { token: options.token } : {}),
              queries: [`created:>=${sinceDate}`],
              maxRepos: Math.min(options.maxRepos ?? 500, 1000),
              maxPagesPerQuery: 5,
              ...(options.restPacingMs !== undefined ? { restPacingMs: options.restPacingMs } : {}),
              log,
            });
            for (const facts of discovery.repos) upsertRepo(db, facts, now.toISOString());
            for (const message of discovery.errors) {
              const text = `discover: ${message}`;
              errors.push(text);
              recordScanError(db, scanId, 'refresh', text, now.toISOString(), inferErrorMeta(message));
              log(text);
            }
            corpusRef.value = { repos: discovery.repos, complete: discovery.complete, via: discovery.via, errors: [] };
            setMetaValue(db, 'last-incremental-at', now.toISOString());
            setMetaValue(db, 'corpus-watermark', sinceDate);
            markDone('refresh');
            log(`refresh: ${refreshed} refreshed, ${discovery.repos.length} discovered since ${sinceDate}`);
          } catch (error) {
            fail('refresh', error);
          }
        });
      } else {
        log('refresh: skipped (resume checkpoint)');
      }
    } else if (!done.has('corpus')) {
      await trackStage('corpus', () => corpusRef.value?.repos.length ?? 0, async () => {
        try {
          const corpus = await fetchCorpus(http, {
            ...(options.token ? { token: options.token } : {}),
            ...(options.maxRepos ? { maxRepos: options.maxRepos } : {}),
            ...(options.restPacingMs !== undefined ? { restPacingMs: options.restPacingMs } : {}),
            log,
          });
          corpusRef.value = corpus;
          for (const facts of corpus.repos) upsertRepo(db, facts, now.toISOString());
          for (const message of corpus.errors) fail('corpus', message);
          // Only a genuinely complete sweep may set the flag: a capped weekly
          // scan must not overwrite the verdict of the last full sweep, or the
          // health gate would fail forever. Partial progress is recorded in
          // separate keys instead.
          if (corpus.complete) setMetaValue(db, 'corpus-complete', '1');
          setMetaValue(db, 'corpus-last-scan-complete', corpus.complete ? '1' : '0');
          setMetaValue(db, 'corpus-last-scan-at', now.toISOString());
          markDone('corpus');
        } catch (error) {
          fail('corpus', error);
        }
      });
    } else {
      log('corpus: skipped (resume checkpoint)');
    }
    const repoRows = allRepos(db);
    if (!repoRows.length) {
      finishScan(db, scanId, 'failed', 0, Date.now() - startedAt, errors.join('; ') || 'no repositories collected');
      return {
        scanId,
        date,
        status: 'failed',
        mode,
        durationMs: Date.now() - startedAt,
        resumed: pending !== null,
        repos: 0,
        npmPackages: 0,
        mappings: 0,
        unmatched: 0,
        ambiguous: 0,
        corpusComplete: false,
        via: corpusRef.value?.via ?? 'none',
        coverage: { repos: 0, mapped: 0, withWeekly: 0, withReleases: 0 },
        errors: errors.length ? errors : ['GitHub 没有返回任何仓库（检查 token / 网络）'],
        segments: [],
        top: [],
        paths,
        stages: stageRecords,
      };
    }

    // ---- details (CI / tests / contributors / package.json) ------------------
    let detailsEnriched = 0;
    if (!done.has('details')) {
      const ttlMs = (options.detailsTtlHours ?? 168) * 3_600_000;
      const dbById = new Map(repoRows.map((repo) => [repo.id, repo]));
      const fresh = new Set(
        repoRows
          .filter((repo) => repo.detailsFetchedAt && now.getTime() - Date.parse(repo.detailsFetchedAt) < ttlMs)
          .map((repo) => repo.id),
      );
      // REST corpus rows carry no detail facts, but the DB rows already have
      // node ids from earlier GraphQL runs, so details can still run.
      const targets: RepoFacts[] = corpusRef.value?.via === 'graphql' ? corpusRef.value.repos : repoRows;
      if (!targets.some((repo) => repo.nodeId)) {
        log('details: skipped (no repository node ids)');
        markDone('details');
      } else {
        await trackStage('details', () => detailsEnriched, async () => {
          try {
            const result = await enrichDetails(http, targets, {
              ...(options.token ? { token: options.token } : {}),
              log,
              ttlHint: (repo) => {
                if (!fresh.has(repo.id)) return true;
                const row = dbById.get(repo.id);
                return !row || !row.pkgName;
              },
            });
            detailsEnriched = result.enriched;
            for (const facts of targets) {
              if (
                facts.ci !== null ||
                facts.testsCount !== null ||
                facts.contributors !== null ||
                facts.pkgName !== undefined
              ) {
                upsertRepoDetails(db, facts, now.toISOString());
              }
            }
            errors.push(...result.errors.map((message) => `details: ${message}`));
            markDone('details');
          } catch (error) {
            fail('details', error);
          }
        });
      }
    } else {
      log('details: skipped (resume checkpoint)');
    }

    // ---- npm + mapping ------------------------------------------------------
    let npmCount = 0;
    let unmatched = 0;
    let ambiguous = 0;
    if (!done.has('npm')) {
      await trackStage('npm', () => npmCount, async () => {
        try {
          // Search pages are cached in the DB so an incremental run does not
          // re-fetch identical keyword pages every day. TTL 0 disables it.
          const searchCacheTtlHours = options.searchCacheTtlHours ?? 24;
          const searchCacheTtlMs = searchCacheTtlHours * 3_600_000;
          const searchCache =
            searchCacheTtlMs > 0
              ? {
                  get(key: string): string | null {
                    const entry = getEtag(db, key);
                    if (!entry || entry.body === null) return null;
                    return now.getTime() - Date.parse(entry.fetchedAt) <= searchCacheTtlMs ? entry.body : null;
                  },
                  put(key: string, body: string): void {
                    putEtag(db, key, 'ttl', body, now.toISOString());
                  },
                }
              : undefined;
          const search = await searchPackages(http, { log, ...(searchCache ? { cache: searchCache } : {}) });
          for (const message of search.errors.slice(0, 20)) fail('npm', message);
          if (!search.packages.length) throw new Error('npm search returned no packages');
          const packages = search.packages;

          const manualText = options.manualMappingText ?? readIfPresent(paths.mappingPath);
          const manual: MappingPair[] = manualText ? parseManualMapping(manualText) : [];
          const awesomeText = options.awesomePath && existsSync(options.awesomePath) ? readIfPresent(options.awesomePath) : null;
          const awesome: MappingPair[] = awesomeText ? parseAwesomeReadme(awesomeText) : [];
          const repos = allRepos(db);
          const built = buildMappingsIndexed({
            repoIds: repos.map((repo) => repo.id),
            packages,
            manual,
            awesome,
            packageJson: packageJsonMappings(repos),
            existing: allMappings(db),
            repoStars: new Map(repos.map((repo) => [repo.id, repo.stars])),
          });
          // A partial search must never delete registry/awesome rows: prune the
          // weak heuristics and merge instead of rebuilding from scratch.
          if (search.errors.length === 0) {
            replaceMappings(db, built.mapping, ['heuristic', 'registry', 'awesome']);
          } else {
            pruneWeakHeuristics(db, 0.85);
            upsertMappings(db, built.mapping);
          }
          unmatched = built.unmatched.length;
          ambiguous = built.ambiguous.length;
          setMetaValue(db, 'mapping-unmatched', String(built.unmatched.length));
          replaceMappingCandidates(db, built.unmatched, built.ambiguous, now.toISOString());
          setMetaValue(db, 'mapping-version', now.toISOString());

          // Only mapped packages feed a snapshot, so only those need downloads.
          const names = [...new Set(built.mapping.map((pair) => pair.npmName))];
          if (names.length) {
            const knownWeekly = new Map<string, number>();
            for (const pkg of packages) if (pkg.weekly !== null) knownWeekly.set(pkg.name, pkg.weekly);
            const ttlHours = options.downloadTtlHours ?? (mode === 'incremental' ? 168 : 0);
            let targets = names;
            if (ttlHours > 0) {
              const fetchedAt = new Map(
                (db.raw.prepare('SELECT name, fetched_at FROM npm_packages').all() as { name: string; fetched_at: string }[]).map(
                  (row) => [row.name, row.fetched_at],
                ),
              );
              targets = names.filter((name) => {
                const at = fetchedAt.get(name);
                return at === undefined || now.getTime() - Date.parse(at) > ttlHours * 3_600_000;
              });
            }
            if (!targets.length) {
              // Everything is fresh: keep the stored count instead of calling
              // the API for nothing.
              npmCount = (db.raw.prepare('SELECT COUNT(*) AS n FROM npm_packages').get() as { n: number } | undefined)?.n ?? 0;
            } else {
              const downloads = await fetchDownloadStats(http, targets, { now, log, knownWeekly });
              for (const message of downloads.errors.slice(0, 20)) fail('npm', message);
              if (!downloads.stats.size) throw new Error(`no download stats for ${targets.length} mapped packages`);
              for (const stat of downloads.stats.values()) upsertNpmPackage(db, stat);
              npmCount = (db.raw.prepare('SELECT COUNT(*) AS n FROM npm_packages').get() as { n: number } | undefined)?.n ?? 0;
            }
          }
          markDone('npm');
          log(`npm: ${packages.length} packages searched, ${names.length} mapped, ${npmCount} with downloads, ${built.mapping.length} mappings`);
        } catch (error) {
          fail('npm', error);
        }
      });
    } else {
      npmCount = (db.raw.prepare('SELECT COUNT(*) AS n FROM npm_packages').get() as { n: number } | undefined)?.n ?? 0;
      unmatched = Number((db.raw.prepare("SELECT value FROM meta WHERE key = 'mapping-unmatched'").get() as { value: string } | undefined)?.value ?? 0);
    }

    // ---- releases (opt-in; normally its own task) ---------------------------
    let releasesRefreshed = 0;
    if (!done.has('releases')) {
      if (options.withReleases === true && !options.skipReleases) {
        await trackStage('releases', () => releasesRefreshed, async () => {
          try {
            const result = await runReleases(db, {
              ...(options.token ? { token: options.token } : {}),
              now,
              http,
              log,
              scope: 'all',
              budget: options.releaseBudget ?? 250,
              ttlHours: options.releaseTtlHours ?? 24,
              useGraphql: false,
            });
            releasesRefreshed = result.refreshed;
            for (const message of result.errors.slice(0, 20)) fail('releases', message);
            log(`releases: ${result.refreshed}/${result.candidates} refreshed`);
            markDone('releases');
          } catch (error) {
            fail('releases', error);
          }
        });
      } else {
        log('releases: skipped (use --with-releases or eco-core releases)');
      }
    }

    // ---- snapshot + segments ------------------------------------------------
    let written = 0;
    if (!done.has('snapshot')) {
      await trackStage('snapshot', () => written, async () => {
        try {
          const book = new SegmentBook({ filePath: paths.rulesPath });
          book.maybeReload();
          const overrideMap = loadOverrides(db);
          const mappingRows = allMappings(db);
          const npmByName = new Map(
            (
              db.raw.prepare('SELECT name, weekly_downloads, range_prev FROM npm_packages').all() as unknown as {
                name: string;
                weekly_downloads: number;
                range_prev: number | null;
              }[]
            ).map((row) => [row.name, { weekly: row.weekly_downloads, prev: row.range_prev }]),
          );
          const repos = allRepos(db);
          const weeklyByRepo = new Map<string, number>();
          for (const row of mappingRows) {
            const stat = npmByName.get(row.npmName);
            if (stat === undefined) continue;
            weeklyByRepo.set(row.repoId, (weeklyByRepo.get(row.repoId) ?? 0) + stat.weekly);
          }
          const cacheByRepo = releaseCaches(db);
          // Values already materialised, so a repo whose facts did not change
          // does not get a second snapshot row on the next day. The newest date
          // still advances in latest_snapshots and serves read paths.
          const latestByRepo = new Map(
            (
              db.raw
                .prepare('SELECT repo_id, stars, npm_weekly, release_downloads, segment, segment_confidence FROM latest_snapshots')
                .all() as unknown as {
                repo_id: string;
                stars: number;
                npm_weekly: number | null;
                release_downloads: number | null;
                segment: string;
                segment_confidence: number | null;
              }[]
            ).map((row) => [row.repo_id, row]),
          );
          const packageRows = mappingRows.filter((row) => npmByName.has(row.npmName)).length;
          const mappingVersion = readMeta(db, 'mapping-version') ?? date;
          const windows = downloadWindows(now);
          const nowIso = now.toISOString();
          // One transaction for the whole day: 44.8k per-repo commits cost
          // minutes; losing a partially written day on crash is acceptable.
          transaction(db, () => {
            for (const repo of repos) {
              const labels = applyOverride(
                book.classify({ id: repo.id, description: repo.description, topics: repo.topics }),
                overrideMap.get(repo.id) ?? null,
              );
              const primary = labels[0] ?? { segment: 'other', confidence: 0, source: 'rules' as const };
              const cache = cacheByRepo.get(repo.id);
              const snap = {
                repoId: repo.id,
                date,
                stars: repo.stars,
                npmWeekly: weeklyByRepo.get(repo.id) ?? null,
                releaseDownloads: cache?.downloads ?? null,
                segment: primary.segment,
                segmentConfidence: primary.confidence,
              };
              const latest = latestByRepo.get(repo.id);
              const unchanged =
                latest !== undefined &&
                latest.stars === snap.stars &&
                latest.npm_weekly === snap.npmWeekly &&
                latest.release_downloads === snap.releaseDownloads &&
                latest.segment === snap.segment &&
                latest.segment_confidence === snap.segmentConfidence;
              const changed = unchanged ? false : writeSnapshotIfChanged(db, snap, nowIso);
              writeLatestSnapshot(db, snap, nowIso);
              // Labels are cheap relative to snapshots and the heatmap needs the
              // full multi-label population for every historical date.
              writeSnapshotSegments(db, repo.id, date, labels);
              writeSegments(db, repo.id, labels, nowIso);
              if (changed) written++;
            }
            // Per-package window snapshot keeps package identity across later
            // mapping rebuilds; the version records which mapping produced it.
            for (const row of mappingRows) {
              const stat = npmByName.get(row.npmName);
              if (!stat) continue;
              writeSnapshotNpm(db, {
                scanDate: date,
                repoId: row.repoId,
                npmName: row.npmName,
                rangeStart: windows.week.start,
                rangeEnd: windows.week.end,
                weekly: stat.weekly,
                prev: stat.prev,
                mappingSource: row.source,
                mappingVersion,
              });
            }
          });
          markDone('snapshot');
          log(`snapshot: ${written} changed, ${repos.length} materialized, ${packageRows} package rows at ${date}`);
        } catch (error) {
          fail('snapshot', error);
        }
      });
    } else {
      log('snapshot: skipped (resume checkpoint)');
    }

    const status: ScanStatus = errors.length ? 'partial' : 'ok';
    const durationMs = Date.now() - startedAt;
    finishScan(db, scanId, status, repoRows.length, durationMs, errors.length ? errors.slice(0, 20).join('; ') : null);
    const set = topRows(db, { date, limit: options.topN ?? 15 });
    const segments = overview(db, date);
    return {
      scanId,
      date,
      status,
      mode,
      durationMs,
      resumed: pending !== null,
      repos: repoRows.length,
      npmPackages: npmCount,
      mappings: allMappings(db).length,
      unmatched,
      ambiguous,
      corpusComplete: (db.raw.prepare("SELECT value FROM meta WHERE key = 'corpus-complete'").get() as { value: string } | undefined)?.value === '1',
      via: corpusRef.value?.via ?? 'resume',
      coverage: coverage(db),
      errors,
      segments: segments.rows,
      top: set.rows,
      paths,
      stages: stageRecords,
    };
  } finally {
    releaseScanLock(db, owner);
  }
}

function readIfPresent(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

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
export async function runDiscover(db: EcoDb, options: DiscoverOptions = {}): Promise<DiscoverReport> {
  const now = options.now ?? new Date();
  const log = options.log ?? (() => {});
  const http = options.http ?? new HttpClientImpl();
  const today = todayUtc(now);
  const watermark = readMeta(db, 'corpus-watermark');
  const sinceValue = options.since ?? (watermark ? `${watermark}T00:00:00.000Z` : undefined);
  const fromIso = resolveSince(sinceValue, now);
  const fromDate = fromIso.slice(0, 10);
  const owner = options.lockOwner ?? `${process.pid}:${today}:${Math.random().toString(36).slice(2, 10)}`;
  const report: DiscoverReport = {
    from: fromIso,
    to: today,
    found: 0,
    added: 0,
    updated: 0,
    complete: false,
    via: 'none',
    errors: [],
  };

  if (!acquireScanLock(db, owner, process.pid, now, options.lockTtlMs)) {
    log('discover: another scan is running (lock held)');
    report.errors.push('discover: another scan is running (lock held)');
    return report;
  }

  try {
    const corpus = await fetchCorpus(http, {
      ...(options.token ? { token: options.token } : {}),
      queries: [`created:>=${fromDate}`, `pushed:>=${fromDate}`],
      maxRepos: options.maxRepos ?? 1200,
      maxPagesPerQuery: 10,
      log,
    });
    report.found = corpus.repos.length;
    for (const facts of corpus.repos) {
      if (getRepo(db, facts.id) === null) report.added++;
      else report.updated++;
      upsertRepo(db, facts, now.toISOString());
    }
    report.complete = corpus.complete;
    report.via = corpus.via;
    report.errors = corpus.errors;
    setMetaValue(db, 'corpus-watermark', today);
    setMetaValue(db, 'corpus-last-discover-at', now.toISOString());
    log(`discover: +${report.added} new, ${report.updated} updated via ${report.via} (from ${fromDate})`);
    return report;
  } finally {
    releaseScanLock(db, owner);
  }
}

/** Human summary used by the command surface and the tool's text render. */
export function renderScanReport(report: ScanReport): string {
  const lines: string[] = [];
  const scan = report;
  lines.push(
    `dsh 插件生态 ${scan.date}：${scan.repos} 仓库 · 映射 ${scan.coverage.mapped}（${scan.coverage.repos ? round((scan.coverage.mapped / scan.coverage.repos) * 100, 1) : 0}%）· 周下载 ${scan.coverage.withWeekly} · release ${scan.coverage.withReleases}`,
  );
  lines.push(`状态 ${scan.status}${scan.corpusComplete ? '' : '（语料未穷尽）'} · ${scan.via} · ${(scan.durationMs / 1000).toFixed(1)}s${scan.resumed ? ' · 续扫' : ''}`);
  if (scan.segments.length) {
    lines.push('');
    lines.push('赛道（多标签计数）:');
    for (const row of scan.segments.slice(0, 10)) {
      lines.push(`  ${row.segment.padEnd(22)} ${String(row.repos).padStart(4)} 仓库 · ★${String(row.stars).padStart(6)} · 周下载 ${String(row.weeklyDownloads).padStart(7)}`);
    }
  }
  if (scan.top.length) {
    lines.push('');
    lines.push('综合评分 Top（velocity/adoption/quality/maintenance）:');
    for (const row of scan.top) {
      lines.push(
        `  ${row.repoId.padEnd(38)} ${String(row.score).padStart(6)}  v${String(row.velocity).padStart(5)} a${String(row.adoption).padStart(5)} q${String(row.quality).padStart(5)} m${String(row.maintenance).padStart(5)}  ${row.segment}${row.insufficient ? ' ·数据不足' : ''}${row.outlier ? ' ·异常' : ''}`,
      );
    }
  }
  if (scan.errors.length) {
    lines.push('');
    lines.push(`降级 ${scan.errors.length} 处：`);
    for (const error of scan.errors.slice(0, 5)) lines.push(`  - ${error.slice(0, 160)}`);
  }
  lines.push('');
  lines.push(`数据库 ${scan.paths.dbPath} · 未匹配 ${scan.unmatched} 个仓库（eco-core mapping --unmatched 查看）`);
  return lines.join('\n');
}
