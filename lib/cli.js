#!/usr/bin/env node
/** eco-core CLI. Runs the same library the plugin does, so a cron job or a CI
 * step does not need dsh at all. */
import { parseArgs } from 'node:util';
import { ecoPaths, ensureDefaultFiles } from './core/defaults.js';
import { openDb } from './core/db.js';
import { runScan, runReleases, runDiscover, renderScanReport } from './core/scan.js';
import { diffRows, queryReadOnly, topRows, unmatchedRepos } from './core/queries.js';
import { buildExport, buildPanel } from './core/exporters.js';
import { calibrate, renderCalibration } from './core/calibrate.js';
import { evaluateAlerts, loadAlertRules, deliverWebhook } from './core/alerts.js';
import { migrateV1 } from './core/migrate.js';
import { getScanLock, health, healthCheck, pruneSnapshots } from './core/storage.js';
import { readToken } from './core/http.js';
import { expandHome } from './core/util.js';
const FORMATS = ['json', 'jsonl', 'csv', 'md', 'html'];
function usage() {
    return `eco-core — dsh 插件生态情报库

  eco-core scan [--mode full|incremental] [--since 1d] [--resume] [--skip-releases] [--with-releases] [--max-repos N] [--release-budget N]
  eco-core discover [--since 1d]
  eco-core job run daily|weekly|monthly|releases
  eco-core maintenance [--keep-days N] [--vacuum]
  eco-core releases [--scope mapped|all] [--batch N] [--release-budget N] [--release-ttl-hours N]
  eco-core diff [--from YYYY-MM-DD] [--to YYYY-MM-DD]
  eco-core top [--segment S] [--limit N] [--date YYYY-MM-DD]
  eco-core export --format ${FORMATS.join('|')} [--date D] [--limit N] [--out]
  eco-core panel [--date D] [--limit N]        # 写入 <dataDir>/exports/panel.html
  eco-core calibrate [--from D] [--to D] [--k N]
  eco-core alerts [--dry-run] [--webhook URL]
  eco-core health [--check]
  eco-core mapping --unmatched
  eco-core migrate [--from <v1-dir>] [--force]
  eco-core sql "<SELECT ...>" [--limit N]

  全局：--data-dir <dir>   --json`;
}
function str(values, key) {
    const value = values[key];
    return typeof value === 'string' ? value : undefined;
}
function num(values, key) {
    const value = values[key];
    if (typeof value !== 'string')
        return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}
function flag(values, key) {
    return values[key] === true;
}
function emit(value, json) {
    if (json && typeof value !== 'string') {
        process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
        return;
    }
    process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}
async function main(argv) {
    const [command, ...rest] = argv;
    if (!command || command === 'help' || command === '--help') {
        process.stdout.write(`${usage()}\n`);
        return 0;
    }
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            json: { type: 'boolean', default: false },
            'data-dir': { type: 'string' },
            resume: { type: 'boolean', default: false },
            'skip-releases': { type: 'boolean', default: false },
            'with-releases': { type: 'boolean', default: false },
            'max-repos': { type: 'string' },
            'release-budget': { type: 'string' },
            'release-ttl-hours': { type: 'string' },
            mode: { type: 'string' },
            since: { type: 'string' },
            'keep-days': { type: 'string' },
            vacuum: { type: 'boolean', default: false },
            scope: { type: 'string' },
            batch: { type: 'string' },
            check: { type: 'boolean', default: false },
            from: { type: 'string' },
            to: { type: 'string' },
            date: { type: 'string' },
            segment: { type: 'string' },
            limit: { type: 'string' },
            format: { type: 'string' },
            out: { type: 'boolean', default: false },
            'dry-run': { type: 'boolean', default: false },
            webhook: { type: 'string' },
            unmatched: { type: 'boolean', default: false },
            force: { type: 'boolean', default: false },
        },
    });
    const dataDir = str(values, 'data-dir') ?? process.env.ECO_SCAN_DATA_DIR;
    const json = flag(values, 'json');
    const paths = ecoPaths(dataDir);
    ensureDefaultFiles(paths);
    const token = readToken(['GITHUB_TOKEN', 'GH_TOKEN']);
    const maxRepos = num(values, 'max-repos');
    const releaseBudget = num(values, 'release-budget');
    const limit = num(values, 'limit');
    const date = str(values, 'date');
    const from = str(values, 'from');
    const to = str(values, 'to');
    const segment = str(values, 'segment');
    switch (command) {
        case 'scan': {
            const db = openDb(paths.dbPath);
            try {
                const modeValue = str(values, 'mode');
                if (modeValue !== undefined && modeValue !== 'full' && modeValue !== 'incremental') {
                    throw new Error(`unknown mode: ${modeValue} (expected full|incremental)`);
                }
                const since = str(values, 'since');
                const report = await runScan(db, {
                    ...(dataDir ? { dataDir } : {}),
                    ...(token ? { token } : {}),
                    resume: flag(values, 'resume'),
                    skipReleases: flag(values, 'skip-releases'),
                    withReleases: flag(values, 'with-releases'),
                    ...(modeValue ? { mode: modeValue } : {}),
                    ...(since ? { since } : {}),
                    ...(maxRepos !== undefined ? { maxRepos } : {}),
                    ...(releaseBudget !== undefined ? { releaseBudget } : {}),
                    log: json ? () => { } : (message) => process.stderr.write(`[scan] ${message}\n`),
                });
                emit(json ? report : renderScanReport(report), json);
                return report.status === 'failed' ? 1 : 0;
            }
            finally {
                db.close();
            }
        }
        case 'discover': {
            const db = openDb(paths.dbPath);
            try {
                const since = str(values, 'since');
                const report = await runDiscover(db, {
                    ...(token ? { token } : {}),
                    ...(since ? { since } : {}),
                    ...(maxRepos !== undefined ? { maxRepos } : {}),
                    log: json ? () => { } : (message) => process.stderr.write(`[discover] ${message}\n`),
                });
                if (json) {
                    emit(report, true);
                    return 0;
                }
                const lines = [`discover ${report.from} → ${report.to} · 新增 ${report.added} · 更新 ${report.updated} · via ${report.via}`];
                for (const error of report.errors.slice(0, 20))
                    lines.push(`  ! ${error.slice(0, 160)}`);
                emit(lines.join('\n'), false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'job': {
            const job = positionals[1] ?? 'daily';
            const db = openDb(paths.dbPath);
            try {
                const jobLog = json ? () => { } : (message) => process.stderr.write(`[job ${job}] ${message}\n`);
                const base = {
                    ...(dataDir ? { dataDir } : {}),
                    ...(token ? { token } : {}),
                };
                if (job === 'daily') {
                    const report = await runScan(db, { ...base, mode: 'incremental', since: '1d', log: jobLog });
                    emit(json ? report : renderScanReport(report), json);
                    return report.status === 'failed' ? 1 : 0;
                }
                if (job === 'weekly') {
                    const discover = await runDiscover(db, { ...(token ? { token } : {}), since: '7d', log: jobLog });
                    const scan = await runScan(db, { ...base, mode: 'incremental', since: '7d', log: jobLog });
                    if (json) {
                        emit({ discover, scan }, true);
                        return 0;
                    }
                    emit([
                        `weekly discover：新增 ${discover.added} · 更新 ${discover.updated} · via ${discover.via}`,
                        renderScanReport(scan),
                    ].join('\n\n'), false);
                    return scan.status === 'failed' ? 1 : 0;
                }
                if (job === 'monthly') {
                    const report = await runScan(db, { ...base, mode: 'full', log: jobLog });
                    emit(json ? report : renderScanReport(report), json);
                    return report.status === 'failed' ? 1 : 0;
                }
                if (job === 'releases') {
                    const scope = str(values, 'scope') === 'all' ? 'all' : 'mapped';
                    const report = await runReleases(db, {
                        ...(token ? { token } : {}),
                        scope,
                        ...(releaseBudget !== undefined ? { budget: releaseBudget } : {}),
                        log: jobLog,
                    });
                    emit(json ? report : `releases ${report.refreshed}/${report.candidates} refreshed · via ${report.via}`, json);
                    return 0;
                }
                throw new Error(`unknown job: ${job} (expected daily|weekly|monthly|releases)`);
            }
            finally {
                db.close();
            }
        }
        case 'maintenance': {
            const db = openDb(paths.dbPath);
            try {
                const result = pruneSnapshots(db, {
                    keepDates: num(values, 'keep-days') ?? 3,
                    vacuum: flag(values, 'vacuum'),
                });
                if (json) {
                    emit(result, true);
                    return 0;
                }
                emit(`maintenance：删除 ${result.deleted} 行旧快照 · 保留 ${result.keptDates.join(', ') || '(none)'} · 汇总 ${result.months} 个月`, false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'releases': {
            const db = openDb(paths.dbPath);
            try {
                const lock = getScanLock(db);
                if (lock && Date.now() - Date.parse(lock.heartbeatAt) < 30 * 60_000) {
                    const message = `releases: another scan is running (lock held by ${lock.owner})`;
                    emit(message, json);
                    return 1;
                }
                const scope = str(values, 'scope') === 'all' ? 'all' : 'mapped';
                const batchSize = num(values, 'batch');
                const ttlHours = num(values, 'release-ttl-hours');
                const report = await runReleases(db, {
                    ...(token ? { token } : {}),
                    scope,
                    ...(batchSize !== undefined ? { batchSize } : {}),
                    ...(releaseBudget !== undefined ? { budget: releaseBudget } : {}),
                    ...(ttlHours !== undefined ? { ttlHours } : {}),
                    log: json ? () => { } : (message) => process.stderr.write(`[releases] ${message}\n`),
                });
                if (json) {
                    emit(report, true);
                    return 0;
                }
                const lines = [
                    `releases scope=${report.scope} · 候选 ${report.candidates} · 刷新 ${report.refreshed} · 失败 ${report.failed} · via ${report.via}`,
                ];
                for (const error of report.errors.slice(0, 20))
                    lines.push(`  ! ${error.slice(0, 160)}`);
                emit(lines.join('\n'), false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'diff': {
            const db = openDb(paths.dbPath);
            try {
                const result = diffRows(db, to, from);
                if (json) {
                    emit(result, true);
                    return 0;
                }
                const lines = [`${result.from ?? '(none)'} → ${result.to ?? '(none)'}`];
                for (const row of result.rows.slice(0, 30)) {
                    lines.push(`  ${row.repoId.padEnd(40)} npmΔ ${String(row.npmDelta ?? '—').padStart(8)} ★Δ ${String(row.starsDelta).padStart(6)} releaseΔ ${String(row.releaseDelta ?? '—').padStart(8)}`);
                }
                emit(lines.join('\n'), false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'top': {
            const db = openDb(paths.dbPath);
            try {
                const result = topRows(db, {
                    ...(segment ? { segment } : {}),
                    limit: limit ?? 10,
                    ...(date ? { date } : {}),
                });
                if (json) {
                    emit(result, true);
                    return 0;
                }
                const lines = [`${result.date ?? '(no snapshot)'}${segment ? ` · ${segment}` : ''}`];
                for (const row of result.rows) {
                    lines.push(`  ${String(row.rank).padStart(3)} ${row.repoId.padEnd(40)} ${String(row.score).padStart(6)}  ${row.segment}${row.insufficient ? ' · 数据不足' : ''}`);
                }
                emit(lines.join('\n'), false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'export': {
            const format = (str(values, 'format') ?? 'md');
            if (!FORMATS.includes(format))
                throw new Error(`unknown format: ${format}`);
            const db = openDb(paths.dbPath);
            try {
                const result = buildExport({
                    db,
                    format,
                    ...(date ? { date } : {}),
                    ...(limit !== undefined ? { limit } : {}),
                    ...(flag(values, 'out') ? { dataDir: paths.dataDir } : {}),
                });
                if (result.path) {
                    emit(`written ${result.path}`, false);
                }
                else {
                    process.stdout.write(result.content);
                }
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'panel': {
            const db = openDb(paths.dbPath);
            try {
                const result = buildPanel(db, {
                    dataDir: paths.dataDir,
                    ...(limit !== undefined ? { limit } : {}),
                    ...(date ? { date } : {}),
                });
                emit(json ? { path: result.path, date: result.date } : `written ${result.path}`, json);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'calibrate': {
            const db = openDb(paths.dbPath);
            try {
                const report = calibrate(db, {
                    ...(from ? { from } : {}),
                    ...(to ? { to } : {}),
                    ...(limit !== undefined ? { k: limit } : {}),
                });
                emit(json ? report : renderCalibration(report), json);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'alerts': {
            const db = openDb(paths.dbPath);
            try {
                const run = evaluateAlerts(db, loadAlertRules(paths.alertsPath), { dryRun: flag(values, 'dry-run') });
                const webhook = str(values, 'webhook');
                const delivery = webhook ? await deliverWebhook(webhook, run) : null;
                emit(json ? { ...run, delivery } : run.fired.map((event) => event.message).join('\n') || '没有触发告警。', json);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'health': {
            const db = openDb(paths.dbPath);
            try {
                if (flag(values, 'check')) {
                    const check = healthCheck(db);
                    if (json) {
                        emit(check, true);
                        return check.ok ? 0 : 1;
                    }
                    const lines = [check.ok ? 'health: ok' : `health: ${check.problems.length} 个问题`];
                    for (const problem of check.problems)
                        lines.push(`  ! ${problem}`);
                    emit(lines.join('\n'), false);
                    return check.ok ? 0 : 1;
                }
                const report = health(db, paths.dbPath);
                if (json) {
                    emit(report, true);
                    return 0;
                }
                const lines = [
                    `db ${report.dbPath} · schema v${report.schemaVersion}`,
                    `repos ${report.repos} · snapshots ${report.snapshots} · npm ${report.npmPackages} · mappings ${report.mappings}`,
                    `last scan ${report.lastScan ? `${report.lastScan.scanDate} ${report.lastScan.status} (${report.lastScan.repoCount} repos, ${Math.round(report.lastScan.durationMs / 1000)}s)` : 'none'}`,
                    `dates ${report.dates.join(', ') || '(none)'}`,
                ];
                for (const error of report.recentErrors)
                    lines.push(`  ! ${error.scanDate} ${error.message.slice(0, 120)}`);
                emit(lines.join('\n'), false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'mapping': {
            const db = openDb(paths.dbPath);
            try {
                if (!flag(values, 'unmatched')) {
                    emit('用法：eco-core mapping --unmatched', false);
                    return 0;
                }
                const rows = unmatchedRepos(db);
                if (json) {
                    emit(rows.map((repo) => ({ id: repo.id, stars: repo.stars, description: repo.description })), true);
                    return 0;
                }
                const lines = [`${rows.length} 个仓库没有 npm 映射`];
                for (const repo of rows.slice(0, 50)) {
                    lines.push(`  ${repo.id.padEnd(45)} ★${String(repo.stars).padStart(5)}  ${repo.description.slice(0, 60)}`);
                }
                emit(lines.join('\n'), false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'migrate': {
            const db = openDb(paths.dbPath);
            try {
                const result = migrateV1(db, expandHome(from ?? paths.dataDir), { force: flag(values, 'force') });
                emit(result, json);
                return 0;
            }
            finally {
                db.close();
            }
        }
        case 'sql': {
            const sql = positionals[0];
            if (!sql)
                throw new Error('usage: eco-core sql "<SELECT ...>"');
            const db = openDb(paths.dbPath);
            try {
                const result = queryReadOnly(db, sql, limit ?? 200);
                if (json) {
                    emit(result, true);
                    return 0;
                }
                emit(`${result.columns.join('\t')}\n${result.rows.map((row) => result.columns.map((column) => String(row[column] ?? '')).join('\t')).join('\n')}${result.truncated ? '\n(truncated)' : ''}`, false);
                return 0;
            }
            finally {
                db.close();
            }
        }
        default:
            throw new Error(`unknown command: ${command}\n\n${usage()}`);
    }
}
main(process.argv.slice(2))
    .then((code) => {
    process.exitCode = code;
})
    .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
});
//# sourceMappingURL=cli.js.map