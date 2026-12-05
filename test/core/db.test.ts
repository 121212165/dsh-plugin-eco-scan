import assert from 'node:assert/strict';
import { test } from 'node:test';

import { migrate, openDb, schemaVersion, SCHEMA_VERSION, transaction } from '../../src/core/db.ts';
import {
  acquireScanLock,
  allSegments,
  finishScan,
  getReleaseCache,
  getRepo,
  getScanLock,
  health,
  healthCheck,
  pruneWeakHeuristics,
  putMapping,
  putReleaseCache,
  recordAlert,
  recordScanError,
  recordScanStage,
  releaseCaches,
  releaseScanLock,
  renewScanLock,
  replaceMappings,
  replaceSegments,
  scanStages,
  snapshotsForDate,
  startScan,
  upsertMappings,
  upsertRepo,
  writeSegments,
  writeSnapshot,
} from '../../src/core/storage.ts';
import type { SegmentLabel } from '../../src/core/types.ts';
import { facts, seedRepo, tempDb } from './helpers.ts';

test('fresh database applies the schema migrations once', () => {
  const { db, path } = tempDb();
  try {
    assert.equal(schemaVersion(db), SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 4);
    assert.ok(path.endsWith('.db'));
    assert.deepEqual(
      db.raw
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all()
        .map((row) => (row as { version: number }).version),
      [2, 3, 4],
    );
    const tables = db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    for (const table of [
      'repos',
      'snapshots',
      'npm_packages',
      'repo_npm_map',
      'repo_segments',
      'scan_errors',
      'alert_events',
      'scan_stages',
      'scan_lock',
      'latest_snapshots',
      'snapshot_npm',
      'mapping_unmatched',
      'mapping_ambiguous',
      'snapshot_monthly',
    ]) {
      assert.ok(tables.includes(table), `${table} exists`);
    }
    const columns = (table: string): string[] =>
      (db.raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((row) => row.name);
    for (const column of ['node_id', 'pkg_name', 'pkg_repo', 'last_seen_at']) {
      assert.ok(columns('repos').includes(column), `repos.${column} exists`);
    }
    for (const column of ['host', 'status', 'kind', 'occurrences']) {
      assert.ok(columns('scan_errors').includes(column), `scan_errors.${column} exists`);
    }
    assert.ok(columns('release_cache').includes('recent_downloads'), 'release_cache.recent_downloads exists');
    const redundant = db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_snapshots_repo'")
      .all();
    assert.equal(redundant.length, 0, 'redundant snapshot index was dropped');
  } finally {
    db.close();
  }
});

test('repo upsert preserves richer fields and normalizes owner case', () => {
  const { db } = tempDb();
  try {
    upsertRepo(db, facts('Owner/Repo', { topics: ['a', 'b'], ci: true }));
    const stored = getRepo(db, 'owner/repo');
    assert.ok(stored);
    assert.deepEqual(stored.topics, ['a', 'b']);
    assert.equal(stored.ci, true);
    upsertRepo(db, facts('owner/repo', { stars: 99, ci: null, topics: [] }));
    const merged = getRepo(db, 'owner/repo');
    assert.equal(merged?.stars, 99);
    assert.equal(merged?.ci, true, 'null detail does not erase a measured value');
    assert.deepEqual(merged?.topics, []);
  } finally {
    db.close();
  }
});

test('snapshots are unique per repo per day and update in place', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    writeSnapshot(db, { repoId: 'o/r', date: '2026-10-01', stars: 1, npmWeekly: 10, releaseDownloads: null, segment: 'other', segmentConfidence: 0 });
    writeSnapshot(db, { repoId: 'o/r', date: '2026-10-01', stars: 2, npmWeekly: 20, releaseDownloads: 5, segment: 'ui-client', segmentConfidence: 0.8 });
    const rows = snapshotsForDate(db, '2026-10-01');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.stars, 2);
    assert.equal(rows[0]?.segment, 'ui-client');
    assert.equal(rows[0]?.npmWeekly, 20);
  } finally {
    db.close();
  }
});

test('multi-label segments replace atomically', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    replaceSegments(db, 'o/r', [
      { segment: 'cost-budget', confidence: 0.7, source: 'rules' },
      { segment: 'telemetry-analytics', confidence: 0.5, source: 'rules' },
    ]);
    assert.equal(allSegments(db).get('o/r')?.length, 2);
    replaceSegments(db, 'o/r', [{ segment: 'override-seg', confidence: 1, source: 'override' }]);
    assert.deepEqual(allSegments(db).get('o/r'), [{ segment: 'override-seg', confidence: 1, source: 'override' }]);
  } finally {
    db.close();
  }
});

test('replaceMappings clears only the requested sources', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    putMapping(db, { repoId: 'o/r', npmName: 'manual-pkg', confidence: 1, source: 'manual' });
    putMapping(db, { repoId: 'o/r', npmName: 'guess-pkg', confidence: 0.4, source: 'heuristic' });
    replaceMappings(db, [{ repoId: 'o/r', npmName: 'next-pkg', confidence: 0.5, source: 'heuristic' }], ['heuristic']);
    const rows = db.raw.prepare('SELECT npm_name, source FROM repo_npm_map ORDER BY npm_name').all() as { npm_name: string; source: string }[];
    assert.deepEqual(rows.map((row) => row.npm_name), ['manual-pkg', 'next-pkg']);
  } finally {
    db.close();
  }
});

test('alert events are deduped per rule/repo/date', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    assert.equal(recordAlert(db, 'rule', 'o/r', '2026-10-01', { a: 1 }), true);
    assert.equal(recordAlert(db, 'rule', 'o/r', '2026-10-01', { a: 2 }), false);
    assert.equal(recordAlert(db, 'rule', 'o/r', '2026-10-02', { a: 2 }), true);
  } finally {
    db.close();
  }
});

test('transactions roll back on error', () => {
  const { db } = tempDb();
  try {
    assert.throws(() =>
      transaction(db, () => {
        seedRepo(db, 'rollback/one');
        throw new Error('boom');
      }),
    );
    assert.equal(getRepo(db, 'rollback/one'), null);
  } finally {
    db.close();
  }
});

test('health reports counts and the last scan', () => {
  const { db, path } = tempDb();
  try {
    const report = health(db, path);
    assert.equal(report.schemaVersion, 4);
    assert.equal(report.repos, 0);
    assert.equal(report.lastScan, null);
  } finally {
    db.close();
  }
});

test('read-only connection rejects writes', () => {
  const { db, path } = tempDb();
  seedRepo(db, 'o/r');
  db.close();
  const readOnly = openDb(path, { readOnly: true });
  try {
    assert.throws(() => readOnly.raw.prepare("INSERT INTO repos (id, created_at, pushed_at, updated_at) VALUES ('x','a','b','c')").run());
  } finally {
    readOnly.close();
  }
});

test('repo upsert stores node id and package facts', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r', { nodeId: 'N1', pkgName: 'pkg-a', pkgRepository: 'https://github.com/o/r' });
    const stored = getRepo(db, 'o/r');
    assert.equal(stored?.nodeId, 'N1');
    assert.equal(stored?.pkgName, 'pkg-a');
    assert.equal(stored?.pkgRepository, 'https://github.com/o/r');
    seedRepo(db, 'o/r', { nodeId: 'N2' });
    assert.equal(getRepo(db, 'o/r')?.pkgName, 'pkg-a', 'null package facts keep stored values');
  } finally {
    db.close();
  }
});

test('writeSegments matches replaceSegments output', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    const labels: SegmentLabel[] = [
      { segment: 'cost-budget', confidence: 0.9, source: 'rules' },
      { segment: 'telemetry-analytics', confidence: 0.4, source: 'rules' },
    ];
    writeSegments(db, 'o/r', labels);
    const viaWrite = allSegments(db).get('o/r');
    replaceSegments(db, 'o/r', labels);
    const viaReplace = allSegments(db).get('o/r');
    assert.deepEqual(viaWrite, viaReplace);
    assert.equal(viaWrite?.length, 2);
  } finally {
    db.close();
  }
});

test('upsertMappings merges without clearing earlier rows', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    putMapping(db, { repoId: 'o/r', npmName: 'manual-pkg', confidence: 1, source: 'manual' });
    putMapping(db, { repoId: 'o/r', npmName: 'old-guess', confidence: 0.5, source: 'heuristic' });
    upsertMappings(db, [
      { repoId: 'o/r', npmName: 'manual-pkg', confidence: 1, source: 'manual' },
      { repoId: 'o/r', npmName: 'new-guess', confidence: 0.9, source: 'heuristic' },
    ]);
    const rows = db.raw.prepare('SELECT npm_name FROM repo_npm_map ORDER BY npm_name').all() as { npm_name: string }[];
    assert.deepEqual(rows.map((row) => row.npm_name), ['manual-pkg', 'new-guess', 'old-guess']);
  } finally {
    db.close();
  }
});

test('pruneWeakHeuristics only deletes weak heuristic rows', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    putMapping(db, { repoId: 'o/r', npmName: 'weak-guess', confidence: 0.4, source: 'heuristic' });
    putMapping(db, { repoId: 'o/r', npmName: 'strong-guess', confidence: 0.9, source: 'heuristic' });
    putMapping(db, { repoId: 'o/r', npmName: 'registry-pkg', confidence: 0.4, source: 'registry' });
    assert.equal(pruneWeakHeuristics(db), 1);
    const rows = db.raw.prepare('SELECT npm_name FROM repo_npm_map ORDER BY npm_name').all() as { npm_name: string }[];
    assert.deepEqual(rows.map((row) => row.npm_name), ['registry-pkg', 'strong-guess']);
  } finally {
    db.close();
  }
});

test('releaseCaches maps every row in one query and keeps recent downloads', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    seedRepo(db, 'o/other');
    putReleaseCache(db, 'o/r', 100, 'etag-a', '2026-10-01T00:00:00.000Z', 7);
    putReleaseCache(db, 'o/other', 200, null, '2026-10-01T00:00:00.000Z');
    const cache = releaseCaches(db);
    assert.deepEqual(cache.get('o/r'), { downloads: 100, etag: 'etag-a', recentDownloads: 7, fetchedAt: '2026-10-01T00:00:00.000Z' });
    assert.equal(cache.get('o/other')?.recentDownloads, null);
    putReleaseCache(db, 'o/r', 150, 'etag-b', '2026-10-02T00:00:00.000Z');
    assert.equal(getReleaseCache(db, 'o/r')?.downloads, 150);
    assert.equal(getReleaseCache(db, 'o/r')?.recentDownloads, 7, 'null recent downloads preserve the stored value');
  } finally {
    db.close();
  }
});

test('scan lock serializes owners, renews, expires and releases', () => {
  const { db } = tempDb();
  try {
    const t0 = new Date('2026-10-01T00:00:00.000Z');
    assert.equal(acquireScanLock(db, 'alpha', 111, t0), true);
    assert.equal(getScanLock(db)?.owner, 'alpha');
    assert.equal(getScanLock(db)?.pid, 111);
    assert.equal(acquireScanLock(db, 'beta', 222, new Date('2026-10-01T00:10:00.000Z')), false);
    assert.equal(renewScanLock(db, 'alpha', new Date('2026-10-01T00:10:00.000Z')), true);
    assert.equal(renewScanLock(db, 'beta', new Date('2026-10-01T00:10:00.000Z')), false);
    assert.equal(acquireScanLock(db, 'beta', 222, new Date('2026-10-01T00:41:00.000Z')), true, 'stale heartbeat can be stolen');
    assert.equal(getScanLock(db)?.owner, 'beta');
    releaseScanLock(db, 'alpha');
    assert.equal(getScanLock(db)?.owner, 'beta', 'wrong owner cannot release');
    releaseScanLock(db, 'beta');
    assert.equal(getScanLock(db), null);
    assert.equal(renewScanLock(db, 'beta', new Date('2026-10-01T00:42:00.000Z')), false);
  } finally {
    db.close();
  }
});

test('healthCheck flags missing scans, partial scans and stale locks', () => {
  const { db } = tempDb();
  try {
    assert.equal(healthCheck(db).ok, false);
    const scanId = startScan(db, '2026-10-01', '2026-10-01T00:00:00.000Z');
    finishScan(db, scanId, 'partial', 0, 10, 'boom');
    db.raw.prepare("INSERT INTO meta (key, value) VALUES ('corpus-complete', '0')").run();
    const partial = healthCheck(db, { now: new Date('2026-10-01T00:00:00.000Z') });
    assert.equal(partial.ok, false);
    assert.ok(partial.problems.some((problem) => problem.includes('status')), 'flags non-ok scan');
    assert.ok(partial.problems.some((problem) => problem.includes('corpus-complete')), 'flags incomplete corpus');
    finishScan(db, scanId, 'ok', 10, 10, null);
    db.raw.prepare("UPDATE meta SET value = '1' WHERE key = 'corpus-complete'").run();
    assert.equal(acquireScanLock(db, 'alpha', 1, new Date('2026-10-01T00:00:00.000Z')), true);
    assert.equal(healthCheck(db, { now: new Date('2026-10-01T00:01:00.000Z') }).ok, true);
    const stale = healthCheck(db, { now: new Date('2026-10-01T01:00:00.000Z') });
    assert.equal(stale.ok, false);
    assert.ok(stale.problems.some((problem) => problem.includes('lock')), 'flags stale heartbeat');
  } finally {
    db.close();
  }
});

test('scan stages upsert per scan and stage', () => {
  const { db } = tempDb();
  try {
    const scanId = startScan(db, '2026-10-01');
    recordScanStage(db, scanId, {
      stage: 'corpus',
      startedAt: '2026-10-01T00:00:00.000Z',
      durationMs: 1000,
      requests: 10,
      items: 500,
      errors: 1,
      rateLimitRemaining: 4000,
    });
    recordScanStage(db, scanId, {
      stage: 'corpus',
      startedAt: '2026-10-01T00:00:05.000Z',
      durationMs: 2000,
      requests: 20,
      items: 600,
      errors: 2,
      rateLimitRemaining: 3990,
    });
    const rows = scanStages(db, scanId);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      stage: 'corpus',
      startedAt: '2026-10-01T00:00:05.000Z',
      durationMs: 2000,
      requests: 20,
      items: 600,
      errors: 2,
      rateLimitRemaining: 3990,
    });
  } finally {
    db.close();
  }
});

test('recordScanError aggregates matching errors when metadata is present', () => {
  const { db } = tempDb();
  try {
    const scanId = startScan(db, '2026-10-01');
    const now = '2026-10-01T00:00:00.000Z';
    recordScanError(db, scanId, 'npm', 'circuit open', now, { host: 'api.npmjs.org', status: 429, kind: 'http' });
    recordScanError(db, scanId, 'npm', 'circuit open', now, { host: 'api.npmjs.org', status: 429, kind: 'http' });
    recordScanError(db, scanId, 'npm', 'plain failure', now);
    const rows = db.raw
      .prepare('SELECT message, host, status, kind, occurrences FROM scan_errors WHERE scan_id = ? ORDER BY id')
      .all(scanId) as { message: string; host: string | null; status: number | null; kind: string | null; occurrences: number }[];
    assert.equal(rows.length, 2);
    assert.deepEqual({ ...rows[0] }, { message: 'circuit open', host: 'api.npmjs.org', status: 429, kind: 'http', occurrences: 2 });
    assert.equal(rows[1]?.occurrences, 1);
    assert.equal(rows[1]?.host, null);
  } finally {
    db.close();
  }
});

test('v4 migration backfills latest_snapshots with the newest row per repo', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/newer');
    seedRepo(db, 'o/older');
    writeSnapshot(db, { repoId: 'o/newer', date: '2026-10-01', stars: 1, npmWeekly: null, releaseDownloads: null, segment: 'other', segmentConfidence: 0 });
    writeSnapshot(db, { repoId: 'o/newer', date: '2026-10-02', stars: 5, npmWeekly: 50, releaseDownloads: null, segment: 'other', segmentConfidence: 0.5 });
    writeSnapshot(db, { repoId: 'o/older', date: '2026-10-01', stars: 3, npmWeekly: 30, releaseDownloads: null, segment: 'other', segmentConfidence: 0 });
    // Rebuild the pre-v4 shape so the migration's backfill branch runs again.
    db.raw.exec(
      'DROP TABLE latest_snapshots; DROP TABLE snapshot_npm; DROP TABLE mapping_unmatched; DROP TABLE mapping_ambiguous; DROP TABLE snapshot_monthly;',
    );
    db.raw.prepare('DELETE FROM schema_migrations WHERE version = 4').run();
    assert.equal(migrate(db), 4);
    const rows = db.raw
      .prepare('SELECT repo_id, scan_date, stars, npm_weekly FROM latest_snapshots ORDER BY repo_id')
      .all() as { repo_id: string; scan_date: string; stars: number; npm_weekly: number | null }[];
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        { repo_id: 'o/newer', scan_date: '2026-10-02', stars: 5, npm_weekly: 50 },
        { repo_id: 'o/older', scan_date: '2026-10-01', stars: 3, npm_weekly: 30 },
      ],
    );
  } finally {
    db.close();
  }
});
