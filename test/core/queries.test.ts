import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  UnsafeQueryError,
  assertReadOnlySql,
  coverage,
  diffRows,
  overview,
  qualifiedLatestSnapshotDate,
  queryReadOnly,
  scoreSummary,
  scoredSet,
  topRows,
  topRowsFromSet,
  unmatchedRepos,
} from '../../src/core/queries.ts';
import {
  finishScan,
  putMapping,
  replaceSegments,
  startScan,
  updateScan,
  upsertNpmPackage,
  writeLatestSnapshot,
  writeSnapshot,
  writeSnapshotNpm,
  writeSnapshotSegments,
} from '../../src/core/storage.ts';
import { seedRepo, tempDb } from './helpers.ts';

function snap(repoId: string, date: string, fields: Partial<{ stars: number; npmWeekly: number | null; releaseDownloads: number | null; segment: string }> = {}) {
  return {
    repoId,
    date,
    stars: fields.stars ?? 10,
    npmWeekly: fields.npmWeekly === undefined ? null : fields.npmWeekly,
    releaseDownloads: fields.releaseDownloads === undefined ? null : fields.releaseDownloads,
    segment: fields.segment ?? 'tools-devx',
    segmentConfidence: 0.9,
  };
}

function seedTwoDays() {
  const { db } = tempDb();
  seedRepo(db, 'alice/alpha', { stars: 120, ci: true });
  seedRepo(db, 'bob/beta', { stars: 30, ci: false });
  writeSnapshot(db, snap('alice/alpha', '2026-10-28', { stars: 100, npmWeekly: 100, releaseDownloads: 10, segment: 'cost-budget' }));
  writeSnapshot(db, snap('bob/beta', '2026-10-28', { stars: 30, npmWeekly: 50, releaseDownloads: 0 }));
  writeSnapshot(db, snap('alice/alpha', '2026-10-29', { stars: 120, npmWeekly: 200, releaseDownloads: 30, segment: 'cost-budget' }));
  writeSnapshot(db, snap('bob/beta', '2026-10-29', { stars: 30, npmWeekly: 50, releaseDownloads: 0 }));
  return db;
}

test('scoredSet pairs the latest day with its predecessor and scores growth', () => {
  const db = seedTwoDays();
  const set = scoredSet(db);
  assert.equal(set.date, '2026-10-29');
  assert.equal(set.previousDate, '2026-10-28');
  assert.equal(set.scores.length, 2);
  const alpha = set.scores.find((row) => row.repoId === 'alice/alpha');
  assert.ok(alpha);
  assert.equal(alpha.npmWeekly, 200);
  assert.equal(alpha.segment, 'cost-budget');
  assert.ok(alpha.growthRate !== null && alpha.growthRate > 0.8);
  assert.ok(alpha.score > 0 && alpha.score <= 100);
  assert.equal(scoreSummary(set.scores).insufficient, 0);
});

test('when no earlier snapshot exists, npm_packages prev supplies the baseline', () => {
  const { db } = tempDb();
  seedRepo(db, 'alice/solo');
  upsertNpmPackage(db, { name: 'solo-pkg', weekly: 70, prev: 60, growthPct: 1 / 6, fetchedAt: '2026-10-29T00:00:00.000Z' });
  putMapping(db, { repoId: 'alice/solo', npmName: 'solo-pkg', confidence: 1, source: 'manual' });
  writeSnapshot(db, { ...snap('alice/solo', '2026-10-29'), npmWeekly: null });

  const set = scoredSet(db);
  assert.equal(set.previousDate, null);
  const row = set.scores[0];
  assert.equal(row?.npmWeekly, 70);
  assert.ok((row?.growthRate ?? 0) > 0, 'growth comes from the package range data');
  assert.equal(row?.insufficient, false);
});

test('topRows filters by segment and limit, and can include insufficient rows', () => {
  const db = seedTwoDays();
  const cost = topRows(db, { segment: 'cost-budget' });
  assert.equal(cost.date, '2026-10-29');
  assert.deepEqual(cost.rows.map((row) => row.repoId), ['alice/alpha']);
  assert.equal(topRows(db, { limit: 1 }).rows.length, 1);
  assert.equal(topRows(db, { segment: 'nope' }).rows.length, 0);

  seedRepo(db, 'carol/tiny');
  writeSnapshot(db, snap('carol/tiny', '2026-10-29', { npmWeekly: 5 }));
  writeSnapshot(db, snap('carol/tiny', '2026-10-28', { npmWeekly: 1 }));
  const visible = topRows(db, { limit: 10 }).rows;
  assert.ok(!visible.some((row) => row.repoId === 'carol/tiny'), 'prev < 5 is hidden by default');
  const all = topRows(db, { limit: 10, includeInsufficient: true }).rows;
  assert.ok(all.some((row) => row.repoId === 'carol/tiny'));
});

test('diffRows computes stars/npm/release deltas and sorts by movement', () => {
  const db = seedTwoDays();
  const diff = diffRows(db);
  assert.equal(diff.from, '2026-10-28');
  assert.equal(diff.to, '2026-10-29');
  const alpha = diff.rows.find((row) => row.repoId === 'alice/alpha');
  assert.deepEqual(alpha?.to, { date: '2026-10-29', stars: 120, npmWeekly: 200, releaseDownloads: 30 });
  assert.equal(alpha?.npmDelta, 100);
  assert.equal(alpha?.starsDelta, 20);
  assert.equal(alpha?.releaseDelta, 20);
  assert.equal(diff.rows[0]?.repoId, 'alice/alpha');
  const beta = diff.rows.find((row) => row.repoId === 'bob/beta');
  assert.equal(beta?.npmDelta, 0);

  const noBaseline = diffRows(db, '2026-10-28', '2026-10-28');
  assert.equal(noBaseline.from, '2026-10-28', 'explicit from wins');
  assert.ok(noBaseline.rows.every((row) => row.starsDelta === 0 && row.from !== null));
});

test('overview counts multi-label repos in every segment they belong to', () => {
  const db = seedTwoDays();
  replaceSegments(db, 'alice/alpha', [
    { segment: 'cost-budget', confidence: 0.9, source: 'rules' },
    { segment: 'tools-devx', confidence: 0.5, source: 'rules' },
  ]);
  writeSnapshotSegments(db, 'alice/alpha', '2026-10-29', [
    { segment: 'cost-budget', confidence: 0.9, source: 'rules' },
    { segment: 'tools-devx', confidence: 0.5, source: 'rules' },
  ]);
  const result = overview(db);
  assert.equal(result.totalRepos, 2);
  const cost = result.rows.find((row) => row.segment === 'cost-budget');
  const tools = result.rows.find((row) => row.segment === 'tools-devx');
  assert.equal(cost?.repos, 1);
  assert.equal(tools?.repos, 2, 'alpha appears under both labels, beta under its snapshot label');
  assert.equal(cost?.weeklyDownloads, 200);
  assert.equal(cost?.multiLabel, 2);
});

test('unmatchedRepos lists live repos with no mapping, most stars first', () => {
  const { db } = tempDb();
  seedRepo(db, 'a/small', { stars: 5 });
  seedRepo(db, 'a/big', { stars: 500 });
  seedRepo(db, 'a/archived', { stars: 900, archived: true });
  seedRepo(db, 'a/mapped', { stars: 50 });
  putMapping(db, { repoId: 'a/mapped', npmName: 'mapped', confidence: 1, source: 'manual' });
  assert.deepEqual(unmatchedRepos(db).map((repo) => repo.id), ['a/big', 'a/small']);
});

test('read-only guard strips comments and rejects writes, multiple statements and unknown tables', () => {
  assert.equal(assertReadOnlySql('SELECT * FROM repos;'), 'SELECT * FROM repos');
  assert.equal(assertReadOnlySql('/* hi */ SELECT id FROM repos -- trailing'), 'SELECT id FROM repos');
  assert.equal(
    assertReadOnlySql('WITH recent AS (SELECT * FROM snapshots) SELECT * FROM recent'),
    'WITH recent AS (SELECT * FROM snapshots) SELECT * FROM recent',
  );
  assert.equal(assertReadOnlySql('EXPLAIN SELECT * FROM repos'), 'EXPLAIN SELECT * FROM repos');
  assert.equal(assertReadOnlySql('select count(*) from repos r join npm_packages p on 1=1'), 'select count(*) from repos r join npm_packages p on 1=1');

  for (const sql of [
    '',
    '   ',
    'DELETE FROM repos',
    'SELECT * FROM repos; DROP TABLE repos',
    'PRAGMA table_info(repos)',
    'SELECT * FROM secret_table',
    'INSERT INTO repos VALUES (1)',
    'UPDATE repos SET stars = 0',
  ]) {
    assert.throws(() => assertReadOnlySql(sql), UnsafeQueryError, sql);
  }
});

test('queryReadOnly wraps the query, caps rows and reports truncation', () => {
  const { db } = tempDb();
  for (const id of ['a/one', 'a/two', 'a/three']) seedRepo(db, id);
  const result = queryReadOnly(db, 'SELECT id FROM repos ORDER BY id', 2);
  assert.equal(result.rows.length, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.columns, ['id']);
  assert.deepEqual(result.rows.map((row) => row.id), ['a/one', 'a/three']);
  const all = queryReadOnly(db, 'SELECT COUNT(*) AS n FROM repos', 10);
  assert.equal(all.rows[0]?.n, 3);
  assert.equal(all.truncated, false);
  assert.throws(() => queryReadOnly(db, 'DELETE FROM repos'), UnsafeQueryError);
});

test('coverage reports mapped repos and snapshot completeness', () => {
  const db = seedTwoDays();
  putMapping(db, { repoId: 'alice/alpha', npmName: 'alpha', confidence: 1, source: 'manual' });
  const stats = coverage(db);
  assert.equal(stats.repos, 2);
  assert.equal(stats.mapped, 1);
  assert.equal(stats.withWeekly, 2, 'both repos carry a weekly figure');
});

test('scoreSummary reports median, outliers and insufficient counts', () => {
  const rows = [
    { score: 10, outlier: false, insufficient: false },
    { score: 20, outlier: true, insufficient: false },
    { score: 30, outlier: false, insufficient: true },
  ] as never[];
  assert.deepEqual(scoreSummary(rows), { median: 20, outliers: 1, insufficient: 1 });
  assert.deepEqual(scoreSummary([]), { median: 0, outliers: 0, insufficient: 0 });
});

test('default reads skip a newer partial snapshot that never finished its snapshot stage', () => {
  const { db } = tempDb();
  for (let index = 0; index < 10; index++) {
    const id = `alice/repo-${index}`;
    seedRepo(db, id);
    writeSnapshot(db, snap(id, '2026-10-28', { npmWeekly: 10 }));
  }
  writeSnapshot(db, snap('alice/repo-0', '2026-10-29', { npmWeekly: 999 }));

  const previous = startScan(db, '2026-10-28', '2026-10-28T00:00:00.000Z');
  finishScan(db, previous, 'ok', 10, 10, null);
  const latest = startScan(db, '2026-10-29', '2026-10-29T00:00:00.000Z');
  finishScan(db, latest, 'partial', 1, 10, 'npm: circuit open');

  assert.equal(qualifiedLatestSnapshotDate(db), '2026-10-28');
  assert.equal(scoredSet(db).date, '2026-10-28');
  assert.equal(topRows(db).date, '2026-10-28');
  assert.equal(overview(db).date, '2026-10-28');
  assert.equal(coverage(db).withWeekly, 10, 'coverage reads the qualified day, not the partial one');
});

test('a partial scan with a finished npm stage and a near-complete snapshot still qualifies', () => {
  const { db } = tempDb();
  for (let index = 0; index < 10; index++) {
    const id = `alice/repo-${index}`;
    seedRepo(db, id);
    writeSnapshot(db, snap(id, '2026-10-28', { npmWeekly: 10 }));
  }
  for (let index = 0; index < 9; index++) {
    writeSnapshot(db, snap(`alice/repo-${index}`, '2026-10-29', { npmWeekly: 20 }));
  }
  const previous = startScan(db, '2026-10-28', '2026-10-28T00:00:00.000Z');
  finishScan(db, previous, 'ok', 10, 10, null);
  const latest = startScan(db, '2026-10-29', '2026-10-29T00:00:00.000Z');
  updateScan(db, latest, {
    stage: 'snapshot',
    checkpoint: { done: ['corpus', 'details', 'npm', 'snapshot'], date: '2026-10-29' },
  });
  finishScan(db, latest, 'partial', 9, 10, 'releases: timeout');

  assert.equal(qualifiedLatestSnapshotDate(db), '2026-10-29');
});

test('a partial scan whose npm stage never completed is skipped even with a full snapshot', () => {
  const { db } = tempDb();
  for (let index = 0; index < 10; index++) {
    const id = `alice/repo-${index}`;
    seedRepo(db, id);
    writeSnapshot(db, snap(id, '2026-10-28', { npmWeekly: 10 }));
    writeSnapshot(db, snap(id, '2026-10-29', { npmWeekly: 999 }));
  }
  const previous = startScan(db, '2026-10-28', '2026-10-28T00:00:00.000Z');
  finishScan(db, previous, 'ok', 10, 10, null);
  const latest = startScan(db, '2026-10-29', '2026-10-29T00:00:00.000Z');
  updateScan(db, latest, {
    stage: 'snapshot',
    checkpoint: { done: ['corpus', 'details', 'snapshot'], date: '2026-10-29' },
  });
  finishScan(db, latest, 'partial', 10, 10, 'npm: circuit open');

  assert.equal(qualifiedLatestSnapshotDate(db), '2026-10-28');
  assert.equal(topRows(db).date, '2026-10-28');
});

test('snapshot dates without any scan row are still readable as the latest day', () => {
  const { db } = tempDb();
  seedRepo(db, 'alice/alpha');
  writeSnapshot(db, snap('alice/alpha', '2026-10-28', { npmWeekly: 100 }));
  writeSnapshot(db, snap('alice/alpha', '2026-10-29', { npmWeekly: 200 }));
  assert.equal(qualifiedLatestSnapshotDate(db), '2026-10-29');
  assert.equal(topRows(db).date, '2026-10-29');
});

test('scoredSet uses the package window and marks a stable package', () => {
  const { db } = tempDb();
  seedRepo(db, 'alice/pkg');
  writeSnapshot(db, snap('alice/pkg', '2026-10-28', { npmWeekly: 999 }));
  writeSnapshot(db, snap('alice/pkg', '2026-10-29', { npmWeekly: 999 }));
  writeSnapshotNpm(db, {
    scanDate: '2026-10-28',
    repoId: 'alice/pkg',
    npmName: 'the-package',
    rangeStart: '2026-10-21',
    rangeEnd: '2026-10-28',
    weekly: 100,
    prev: 80,
    mappingSource: 'manual',
    mappingVersion: 'v1',
  });
  writeSnapshotNpm(db, {
    scanDate: '2026-10-29',
    repoId: 'alice/pkg',
    npmName: 'the-package',
    rangeStart: '2026-10-22',
    rangeEnd: '2026-10-29',
    weekly: 150,
    prev: 100,
    mappingSource: 'manual',
    mappingVersion: 'v1',
  });

  const set = scoredSet(db);
  const row = set.scores.find((entry) => entry.repoId === 'alice/pkg');
  assert.ok(row);
  assert.equal(row.npmWeekly, 150, 'package weekly wins over the repo-wide snapshot sum');
  assert.equal(row.packageStable, true);
  assert.equal(row.mappingSource, 'manual');
  assert.ok((row.growthRate ?? 0) > 0);
});

test('archived repos are excluded from the scored set and top rows', () => {
  const { db } = tempDb();
  seedRepo(db, 'alice/live', { archived: false });
  seedRepo(db, 'bob/dead', { archived: true });
  writeSnapshot(db, snap('alice/live', '2026-10-28', { npmWeekly: 10 }));
  writeSnapshot(db, snap('alice/live', '2026-10-29', { npmWeekly: 20 }));
  writeSnapshot(db, snap('bob/dead', '2026-10-28', { npmWeekly: 1000 }));
  writeSnapshot(db, snap('bob/dead', '2026-10-29', { npmWeekly: 2000 }));

  const set = scoredSet(db);
  assert.ok(!set.scores.some((row) => row.repoId === 'bob/dead'));
  const top = topRows(db, { includeInsufficient: true, limit: 10 });
  assert.ok(!top.rows.some((row) => row.repoId === 'bob/dead'));
});

test('a materialised latest day still serves every repo for reads', () => {
  const { db } = tempDb();
  seedRepo(db, 'alice/one');
  seedRepo(db, 'bob/two');
  for (const date of ['2026-10-28', '2026-10-29']) {
    writeSnapshot(db, snap('alice/one', date, { npmWeekly: 100 }));
    writeSnapshot(db, snap('bob/two', date, { npmWeekly: 50 }));
  }
  // Day three only rewrites alice; bob is carried forward in latest_snapshots.
  writeSnapshot(db, snap('alice/one', '2026-10-30', { npmWeekly: 300 }));
  writeLatestSnapshot(db, {
    repoId: 'alice/one',
    date: '2026-10-30',
    stars: 10,
    npmWeekly: 300,
    releaseDownloads: null,
    segment: 'tools-devx',
    segmentConfidence: 0.9,
  });
  writeLatestSnapshot(db, {
    repoId: 'bob/two',
    date: '2026-10-30',
    stars: 10,
    npmWeekly: 50,
    releaseDownloads: null,
    segment: 'tools-devx',
    segmentConfidence: 0.9,
  });

  const set = scoredSet(db);
  assert.equal(set.date, '2026-10-30');
  assert.equal(set.scores.length, 2, 'the carried-forward repo is still scored');
  assert.ok(set.scores.some((row) => row.repoId === 'bob/two'));

  const overviewRows = overview(db);
  assert.equal(overviewRows.date, '2026-10-30');
  assert.equal(overviewRows.totalRepos, 2);

  assert.equal(coverage(db).withWeekly, 2);

  const diff = diffRows(db);
  assert.equal(diff.to, '2026-10-30');
  assert.equal(diff.rows.length, 2);
});

test('topRowsFromSet matches topRows on the same data', () => {
  const db = seedTwoDays();
  const set = scoredSet(db);
  assert.deepEqual(
    topRowsFromSet(db, set, { limit: 10, includeInsufficient: true }),
    topRows(db, { limit: 10, includeInsufficient: true }),
  );
});
