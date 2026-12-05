import { materializedSnapshotDate, snapshotDates } from './storage.js';
export function lastSnapshotDates(db, limit = 12) {
    const all = snapshotDates(db);
    return all.slice(Math.max(0, all.length - Math.max(1, limit)));
}
export function repoSeries(db, repoIds, dates) {
    const series = new Map();
    if (!repoIds.length || !dates.length)
        return series;
    const rows = db.raw
        .prepare(`SELECT repo_id, scan_date, stars, npm_weekly FROM snapshots
       WHERE repo_id IN (${repoIds.map(() => '?').join(',')})
         AND scan_date IN (${dates.map(() => '?').join(',')})
       ORDER BY scan_date`)
        .all(...repoIds, ...dates);
    const seen = new Set();
    for (const row of rows) {
        const list = series.get(row.repo_id) ?? [];
        list.push({ date: row.scan_date, stars: row.stars, weekly: row.npm_weekly });
        series.set(row.repo_id, list);
        seen.add(`${row.repo_id}\u0000${row.scan_date}`);
    }
    // The materialised day may have written only changed repos to `snapshots`;
    // latest_snapshots carries the full population, so fill the missing points.
    const materialized = materializedSnapshotDate(db);
    if (materialized && dates.includes(materialized)) {
        const latest = db.raw
            .prepare(`SELECT repo_id, scan_date, stars, npm_weekly FROM latest_snapshots
         WHERE scan_date = ? AND repo_id IN (${repoIds.map(() => '?').join(',')})`)
            .all(materialized, ...repoIds);
        for (const row of latest) {
            if (seen.has(`${row.repo_id}\u0000${row.scan_date}`))
                continue;
            const list = series.get(row.repo_id) ?? [];
            list.push({ date: row.scan_date, stars: row.stars, weekly: row.npm_weekly });
            series.set(row.repo_id, list);
        }
        for (const list of series.values())
            list.sort((a, b) => a.date.localeCompare(b.date));
    }
    return series;
}
/** Segment × date weekly downloads. Multi-label repos count once per label,
 * matching `overview()`; the LEFT JOIN falls back to the snapshot's primary
 * segment for rows written before `snapshot_segments` existed. */
export function segmentHeatmap(db, options = {}) {
    const dates = lastSnapshotDates(db, options.dates ?? 12);
    const empty = { dates, segments: [], values: new Map(), totals: new Map() };
    if (!dates.length)
        return empty;
    const rows = [];
    const legacy = (queryDates) => queryDates.length
        ? db.raw
            .prepare(`SELECT s.scan_date AS date, COALESCE(ss.segment, s.segment) AS segment_label,
                    SUM(s.npm_weekly) AS weekly
             FROM snapshots s
             LEFT JOIN snapshot_segments ss ON ss.repo_id = s.repo_id AND ss.scan_date = s.scan_date
             WHERE s.scan_date IN (${queryDates.map(() => '?').join(',')})
             GROUP BY s.scan_date, segment_label`)
            .all(...queryDates)
        : [];
    // The materialised day reads latest_snapshots and the current labels, which
    // avoids the large snapshot_segments join for the newest column.
    const materialized = materializedSnapshotDate(db);
    if (materialized !== null && dates.includes(materialized)) {
        const materializedDate = materialized;
        rows.push(...legacy(dates.filter((date) => date !== materializedDate)));
        const latestRows = db.raw
            .prepare(`SELECT COALESCE(rs.segment, ls.segment) AS segment_label, SUM(ls.npm_weekly) AS weekly
         FROM latest_snapshots ls
         LEFT JOIN repo_segments rs ON rs.repo_id = ls.repo_id
         WHERE ls.scan_date = ?
         GROUP BY segment_label`)
            .all(materializedDate);
        if (latestRows.length) {
            for (const row of latestRows)
                rows.push({ date: materializedDate, ...row });
        }
        else {
            rows.push(...legacy([materializedDate]));
        }
    }
    else {
        rows.push(...legacy(dates));
    }
    const bySegment = new Map();
    for (const row of rows) {
        const cells = bySegment.get(row.segment_label) ?? new Map();
        cells.set(row.date, row.weekly === null ? null : Number(row.weekly));
        bySegment.set(row.segment_label, cells);
    }
    const totals = new Map();
    for (const [segment, cells] of bySegment) {
        const latest = dates[dates.length - 1];
        totals.set(segment, cells.get(latest) ?? 0);
    }
    const segments = [...bySegment.keys()]
        .sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || a.localeCompare(b))
        .slice(0, Math.max(1, options.limit ?? 8));
    const values = new Map();
    for (const segment of segments) {
        const cells = bySegment.get(segment);
        values.set(segment, dates.map((date) => cells?.get(date) ?? null));
    }
    return { dates, segments, values, totals };
}
//# sourceMappingURL=history.js.map