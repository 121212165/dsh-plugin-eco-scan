/** Out-of-sample calibration. With at least two snapshots we can ask the only
 * question that matters: did the ranking at T0 predict what actually grew by
 * T1? Spearman over ranks, not Pearson over levels, because both signals are
 * monotone at best.
 *
 * v2 compares the same npm package across consecutive windows (walk-forward),
 * pairs by (repoId, npmName) when per-package snapshots exist, falls back to the
 * legacy repo-level baseline when they do not, and fails closed (`not_identifiable`)
 * instead of publishing a fake negative correlation from too little data. A
 * deterministic bootstrap gives a 95% CI around the velocity Spearman. */
import type { EcoDb } from './db.ts';
export interface CalibrationPair {
    repoId: string;
    npmName?: string;
    velocity: number;
    score: number;
    baseline: number;
    realized: number;
    fromWeekly: number;
    toWeekly: number;
}
export interface CalibrationReport {
    from: string | null;
    to: string | null;
    pairs: number;
    nEff: number;
    windows: number;
    packageLevel: boolean;
    identifiable: boolean;
    ci: {
        low: number;
        high: number;
    } | null;
    spearman: number | null;
    scoreSpearman: number | null;
    baselineSpearman: number | null;
    topOverlap: {
        k: number;
        velocity: number;
        score: number;
        baseline: number;
    } | null;
    reason: string | null;
    rows: CalibrationPair[];
}
export declare function ranks(values: readonly number[]): number[];
/** Pearson correlation of ranks; null when there is too little data or one side
 * is constant (undefined correlation, not zero). */
export declare function spearman(xs: readonly number[], ys: readonly number[]): number | null;
export declare function calibrate(db: EcoDb, options?: {
    from?: string;
    to?: string;
    k?: number;
    minPairs?: number;
    minEff?: number;
    minWindows?: number;
    minCoverage?: number;
    bootstrap?: number;
}): CalibrationReport;
export declare function renderCalibration(report: CalibrationReport): string;
//# sourceMappingURL=calibrate.d.ts.map