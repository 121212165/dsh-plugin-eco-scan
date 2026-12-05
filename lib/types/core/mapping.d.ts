import type { MappingRow } from './types.ts';
import type { NpmPackageInfo } from './collectors/npm.ts';
export interface MappingPair {
    repoId: string;
    npmName: string;
    confidence: number;
    source: MappingRow['source'];
}
export interface MappingResult {
    mapping: MappingRow[];
    unmatched: string[];
    ambiguous: {
        repoId: string;
        candidates: string[];
    }[];
}
export declare function normalizePackageStem(name: string): string;
export declare function normalizeRepoStem(repoId: string): string;
export declare function levenshtein(a: string, b: string): number;
/** Confidence for one repo/package pair, or 0 when they are unrelated. */
export declare function heuristicConfidence(repoId: string, packageName: string): number;
export declare function parseManualMapping(text: string): MappingPair[];
/** Best-effort extraction from an awesome-list style markdown: one repo and
 * one or more npm links per line/table row. */
export declare function parseAwesomeReadme(text: string): MappingPair[];
/** Parse a package.json-style repository URL into owner/repo. */
export declare function repoFromRepositoryUrl(url: string | null): string | null;
export declare function registryMappings(packages: readonly NpmPackageInfo[]): MappingPair[];
export declare function buildMappings(input: {
    repoIds: readonly string[];
    packages: readonly NpmPackageInfo[];
    manual?: readonly MappingPair[];
    awesome?: readonly MappingPair[];
    heuristicFloor?: number;
    now?: string;
}): MappingResult;
export interface IndexedMappingInput {
    repoIds: readonly string[];
    packages: readonly NpmPackageInfo[];
    manual?: readonly MappingPair[];
    awesome?: readonly MappingPair[];
    packageJson?: readonly MappingPair[];
    existing?: readonly MappingRow[];
    repoStars?: ReadonlyMap<string, number>;
    heuristicFloor?: number;
    now?: string;
}
export interface PackageHintRepo {
    id: string;
    pkgName?: string | null;
    pkgRepository?: string | null;
}
/** Map a package.json hint back to its repo. Only accepts the hint when the
 * declared repository resolves to the same repo id, which rejects monorepo
 * sub-packages and unrelated packages that merely reuse a name. */
export declare function packageJsonMappings(repos: readonly PackageHintRepo[]): MappingPair[];
/** Keep at most one repo per package: manual rows are an explicit exception
 * and all survive; otherwise the row with the highest confidence, then the
 * most stars, then the lowest repo id wins. Input order is preserved. */
export declare function enforceOnePackageOneRepo(mapping: readonly MappingRow[], repoStars?: ReadonlyMap<string, number>): MappingRow[];
/** Index-driven mapping build: authoritative sources first, then existing rows
 * that pass the trim floor, then heuristics for still-uncovered repos. The
 * heuristic pass looks candidates up in inverted stem/prefix/token indexes
 * instead of scoring every repo against every package. A tie at the top score
 * is reported as ambiguous and skipped rather than resolved arbitrarily. */
export declare function buildMappingsIndexed(input: IndexedMappingInput): MappingResult;
/** Primary package per repo: highest confidence, then manual first. */
export declare function primaryPackage(rows: readonly MappingRow[]): MappingRow | null;
//# sourceMappingURL=mapping.d.ts.map