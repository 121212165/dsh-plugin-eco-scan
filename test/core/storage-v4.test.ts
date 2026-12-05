import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isMaterializedDate,
  latestSnapshotDate,
  mappingAmbiguousRows,
  mappingUnmatchedRows,
  materializedSnapshotDate,
  previousSnapshotDate,
  pruneSnapshots,
  replaceMappingCandidates,
  snapshotDates,
  snapshotNpmRows,
  snapshotsAsOf,
  snapshotsForDate,
  writeLatestSnapshot,
  writeSnapshot,
  writeSnapshotIfChanged,
  writeSnapshotNpm,
  writeSnapshotSegments,
} from '../../src/core/storage.ts';
import type { SnapshotWrite } from '../../src/core/types.ts';
import { seedRepo, tempDb } from './helpers.ts';

function snap(repoId: string, date: string, stars: number, npmWeekly: number | null = null): SnapshotWrite {
  return { repoId, date, stars, npmWeekly, releaseDownloads: null, segment: 'other', segmentConfidence: 0.5 };
}

test('writeSnapshotIfChanged writes once and only updates real changes', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    assert.equal(writeSnapshotIfChanged(db, snap('o/r', '2026-10-01', 10, 100)), true);
    assert.equal(writeSnapshotIfChanged(db, snap('o/r', '2026-10-01', 10, 100)), false, 'identical rewrite is skipped');
    assert.equal(writeSnapshotIfChanged(db, snap('o/r', '2026-10-01', 11, 100)), true, 'stars change is written');
    assert.equal(writeSnapshotIfChanged(db, snap('o/r', '2026-10-01', 11, 120)), true, 'npm change is written');
    assert.equal(writeSnapshotIfChanged(db, snap('o/r', '2026-10-01', 11, null)), true, 'value to null is written');
    assert.equal(writeSnapshotIfChanged(db, snap('o/r', '2026-10-01', 11, null)), false);
    const rows = snapshotsForDate(db, '2026-10-01');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.stars, 11);
    assert.equal(rows[0]?.npmWeekly, null);
  } finally {
    db.close();
  }
});

test('latest materialisation serves complete days while as-of carries values forward', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/a');
    seedRepo(db, 'o/b');
    writeSnapshot(db, snap('o/a', '2026-10-01', 10, 100));
    writeSnapshot(db, snap('o/b', '2026-10-01', 20, 200));
    // Only o/a changed on the third; the materialised day is the fifth.
    writeSnapshot(db, snap('o/a', '2026-10-03', 15, 150));
    writeLatestSnapshot(db, snap('o/a', '2026-10-05', 15, 150));
    writeLatestSnapshot(db, snap('o/b', '2026-10-05', 20, 200));

    assert.equal(materializedSnapshotDate(db), '2026-10-05');
    assert.equal(isMaterializedDate(db, '2026-10-05'), true);
    assert.equal(isMaterializedDate(db, '2026-10-01'), false);

    const latest = snapshotsForDate(db, '2026-10-05');
    assert.equal(latest.length, 2, 'latest rows cover repos without a new event row');
    const latestA = latest.find((row) => row.repoId === 'o/a');
    assert.equal(latestA?.stars, 15);
    assert.equal(latestA?.id, 0);
    assert.equal(latestA?.date, '2026-10-05');
    assert.equal(latest.find((row) => row.repoId === 'o/b')?.stars, 20);

    const rawCount = db.raw.prepare('SELECT COUNT(*) AS n FROM snapshots WHERE scan_date = ?').get('2026-10-05') as { n: number };
    assert.equal(rawCount.n, 0, 'the materialised day has no event row of its own');

    const asOf = snapshotsAsOf(db, '2026-10-03');
    assert.equal(asOf.length, 2);
    const carried = asOf.find((row) => row.repoId === 'o/b');
    assert.equal(carried?.stars, 20);
    assert.equal(carried?.date, '2026-10-01', 'as-of carries a two-day-old value forward');

    assert.equal(snapshotsAsOf(db, '2026-10-05').length, 0, 'the materialised date reads its exact rows');
  } finally {
    db.close();
  }
});

test('snapshot dates union materialised days with event days', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/a');
    writeSnapshot(db, snap('o/a', '2026-10-01', 10));
    writeLatestSnapshot(db, snap('o/a', '2026-10-02', 12));

    assert.deepEqual(snapshotDates(db), ['2026-10-01', '2026-10-02']);
    assert.equal(latestSnapshotDate(db), '2026-10-02');
    assert.equal(previousSnapshotDate(db, '2026-10-02'), '2026-10-01');
    assert.equal(previousSnapshotDate(db, '2026-10-01'), null);
  } finally {
    db.close();
  }
});

test('snapshot_npm upserts per scan/repo/package and reads back', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/r');
    writeSnapshotNpm(db, {
      scanDate: '2026-10-01',
      repoId: 'o/r',
      npmName: 'pkg-a',
      rangeStart: '2026-09-24',
      rangeEnd: '2026-09-30',
      weekly: 10,
      prev: 8,
      mappingSource: 'registry',
      mappingVersion: 'v1',
    });
    writeSnapshotNpm(db, {
      scanDate: '2026-10-01',
      repoId: 'o/r',
      npmName: 'pkg-a',
      rangeStart: '2026-09-24',
      rangeEnd: '2026-09-30',
      weekly: 12,
      prev: 10,
      mappingSource: 'registry',
      mappingVersion: 'v2',
    });
    writeSnapshotNpm(db, {
      scanDate: '2026-10-01',
      repoId: 'o/r',
      npmName: 'pkg-b',
      rangeStart: '2026-09-24',
      rangeEnd: '2026-09-30',
      weekly: null,
      prev: null,
      mappingSource: 'heuristic',
      mappingVersion: 'v2',
    });

    const rows = snapshotNpmRows(db, '2026-10-01');
    assert.equal(rows.length, 2, 'the second write updates in place');
    assert.deepEqual({ ...rows[0] }, {
      scanDate: '2026-10-01',
      repoId: 'o/r',
      npmName: 'pkg-a',
      rangeStart: '2026-09-24',
      rangeEnd: '2026-09-30',
      weekly: 12,
      prev: 10,
      mappingSource: 'registry',
      mappingVersion: 'v2',
    });
    assert.equal(rows[1]?.mappingSource, 'heuristic');
    assert.equal(snapshotNpmRows(db, '2026-10-02').length, 0);
  } finally {
    db.close();
  }
});

test('replaceMappingCandidates replaces diagnostics wholesale', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/a');
    seedRepo(db, 'o/b');
    replaceMappingCandidates(db, ['o/a', 'o/b'], [{ repoId: 'o/a', candidates: ['pkg-1', 'pkg-2'] }]);
    assert.deepEqual(mappingUnmatchedRows(db), ['o/a', 'o/b']);
    assert.deepEqual(mappingAmbiguousRows(db), [{ repoId: 'o/a', candidates: ['pkg-1', 'pkg-2'] }]);

    replaceMappingCandidates(db, ['o/b'], [{ repoId: 'o/b', candidates: ['pkg-3'] }]);
    assert.deepEqual(mappingUnmatchedRows(db), ['o/b'], 'old unmatched rows are gone');
    assert.deepEqual(mappingAmbiguousRows(db), [{ repoId: 'o/b', candidates: ['pkg-3'] }], 'old candidates are gone');
  } finally {
    db.close();
  }
});

test('pruneSnapshots keeps the newest dates, rolls up months and deletes old rows', () => {
  const { db } = tempDb();
  try {
    seedRepo(db, 'o/a');
    const days = [
      ['2026-09-30', 1],
      ['2026-10-01', 10],
      ['2026-10-02', 20],
      ['2026-10-03', 30],
    ] as const;
    for (const [date, stars] of days) {
      writeSnapshot(db, snap('o/a', date, stars));
      writeSnapshotSegments(db, 'o/a', date, [{ segment: 'other', confidence: 0.5, source: 'rules' }]);
    }

    const result = pruneSnapshots(db, { keepDates: 2 });
    assert.deepEqual(result.keptDates, ['2026-10-02', '2026-10-03']);
    assert.equal(result.deleted, 2);
    assert.equal(result.months, 2);
    assert.deepEqual(snapshotDates(db), ['2026-10-02', '2026-10-03']);

    const segmentDates = db.raw
      .prepare('SELECT DISTINCT scan_date FROM snapshot_segments ORDER BY scan_date')
      .all() as { scan_date: string }[];
    assert.deepEqual(
      segmentDates.map((row) => row.scan_date),
      ['2026-10-02', '2026-10-03'],
      'segments for pruned dates are deleted too',
    );

    const monthly = db.raw
      .prepare('SELECT month, segment, repos, stars, weekly_downloads FROM snapshot_monthly ORDER BY month')
      .all() as { month: string; segment: string; repos: number; stars: number; weekly_downloads: number }[];
    assert.deepEqual(
      monthly.map((row) => ({ ...row })),
      [
        { month: '2026-09', segment: 'other', repos: 1, stars: 1, weekly_downloads: 0 },
        { month: '2026-10', segment: 'other', repos: 3, stars: 60, weekly_downloads: 0 },
      ],
    );
  } finally {
    db.close();
  }
});
