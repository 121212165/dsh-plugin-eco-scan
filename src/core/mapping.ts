/** repo ↔ npm mapping with explicit precedence and confidence:
 *   manual (world-readable YAML, PR-maintained) 1.0
 *   awesome index (cross-checked list)          0.95
 *   registry (package.json repository URL)      1.0
 *   heuristic (normalized name similarity)      0.3–0.85
 * Heuristics only fill repos that no authoritative source covers, and every
 * unmatched repo is reported so a human can extend the manual table. */
import { parse as parseYaml } from 'yaml';
import type { MappingRow } from './types.ts';
import type { NpmPackageInfo } from './collectors/npm.ts';
import { isRecord, normalizeRepoId } from './util.ts';

export interface MappingPair {
  repoId: string;
  npmName: string;
  confidence: number;
  source: MappingRow['source'];
}

export interface MappingResult {
  mapping: MappingRow[];
  unmatched: string[];
  ambiguous: { repoId: string; candidates: string[] }[];
}

export function normalizePackageStem(name: string): string {
  return name
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/^create-/, '')
    .replace(/^(dsh-plugin|dsh-plugins|dsh|plugin)-/, '')
    .replace(/-plugin$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizeRepoStem(repoId: string): string {
  const name = repoId.split('/')[1] ?? repoId;
  return normalizePackageStem(name);
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const insertion = (current[j - 1] ?? 0) + 1;
      const deletion = (previous[j] ?? 0) + 1;
      current[j] = Math.min(substitution, insertion, deletion);
    }
    previous = current;
  }
  return previous[b.length] ?? Math.max(a.length, b.length);
}

/** Confidence for one repo/package pair, or 0 when they are unrelated. */
export function heuristicConfidence(repoId: string, packageName: string): number {
  const repo = normalizeRepoStem(repoId);
  const pkg = normalizePackageStem(packageName);
  if (!repo || !pkg) return 0;
  if (repo === pkg) return 0.85;
  const shorter = repo.length <= pkg.length ? repo : pkg;
  const longer = repo.length <= pkg.length ? pkg : repo;
  if (shorter.length >= 4 && longer.includes(shorter)) return 0.6;
  if (shorter.length >= 5) {
    const distance = levenshtein(repo, pkg);
    if (distance <= 2) return 0.4;
  }
  const repoTokens = new Set(repo.split('-').filter(Boolean));
  const pkgTokens = pkg.split('-').filter(Boolean);
  if (repoTokens.size && pkgTokens.length && pkgTokens.every((token) => repoTokens.has(token))) return 0.5;
  return 0;
}

export function parseManualMapping(text: string): MappingPair[] {
  const document: unknown = parseYaml(text);
  if (document === null || document === undefined) return [];
  const pairs: MappingPair[] = [];
  if (Array.isArray(document)) {
    for (const entry of document) {
      if (!isRecord(entry)) continue;
      const repo = typeof entry.repo === 'string' ? entry.repo : null;
      if (!repo) continue;
      const names = Array.isArray(entry.npm) ? entry.npm : typeof entry.npm === 'string' ? [entry.npm] : [];
      for (const name of names) {
        if (typeof name !== 'string' || !name) continue;
        pairs.push({
          repoId: normalizeRepoId(repo),
          npmName: name,
          confidence: typeof entry.confidence === 'number' ? entry.confidence : 1,
          source: entry.source === 'awesome' || entry.source === 'registry' || entry.source === 'heuristic' ? entry.source : 'manual',
        });
      }
    }
    return pairs;
  }
  if (isRecord(document)) {
    for (const [repo, value] of Object.entries(document)) {
      const names = Array.isArray(value) ? value : [value];
      for (const name of names) {
        if (typeof name !== 'string' || !name) continue;
        pairs.push({ repoId: normalizeRepoId(repo), npmName: name, confidence: 1, source: 'manual' });
      }
    }
  }
  return pairs;
}

const GITHUB_URL = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/;
const NPM_URL = /npmjs\.com\/package\/(@[A-Za-z0-9_.-]+\/)?([A-Za-z0-9_.-]+)/g;

/** Best-effort extraction from an awesome-list style markdown: one repo and
 * one or more npm links per line/table row. */
export function parseAwesomeReadme(text: string): MappingPair[] {
  const pairs: MappingPair[] = [];
  for (const line of text.split(/\r?\n/)) {
    const repoMatch = GITHUB_URL.exec(line);
    if (!repoMatch) continue;
    const repoId = normalizeRepoId(`${repoMatch[1] ?? ''}/${(repoMatch[2] ?? '').replace(/\.git$/, '')}`);
    const names: string[] = [];
    for (const match of line.matchAll(NPM_URL)) {
      names.push(`${match[1] ?? ''}${match[2] ?? ''}`);
    }
    for (const name of names) {
      if (!name) continue;
      pairs.push({ repoId, npmName: name, confidence: 0.95, source: 'awesome' });
    }
  }
  return pairs;
}

/** Parse a package.json-style repository URL into owner/repo. */
export function repoFromRepositoryUrl(url: string | null): string | null {
  if (!url) return null;
  const cleaned = url.replace(/^git\+/, '').replace(/^git@github\.com:/, 'github.com/').replace(/^github:/, 'github.com/');
  const match = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/#?]|$)/.exec(cleaned);
  if (!match) return null;
  return normalizeRepoId(`${match[1] ?? ''}/${match[2] ?? ''}`);
}

export function registryMappings(packages: readonly NpmPackageInfo[]): MappingPair[] {
  const pairs: MappingPair[] = [];
  for (const pkg of packages) {
    const repoId = repoFromRepositoryUrl(pkg.repository);
    if (!repoId) continue;
    pairs.push({ repoId, npmName: pkg.name, confidence: 1, source: 'registry' });
  }
  return pairs;
}

export function buildMappings(input: {
  repoIds: readonly string[];
  packages: readonly NpmPackageInfo[];
  manual?: readonly MappingPair[];
  awesome?: readonly MappingPair[];
  heuristicFloor?: number;
  now?: string;
}): MappingResult {
  const repos = new Set(input.repoIds.map(normalizeRepoId));
  const floor = input.heuristicFloor ?? 0.3;
  const authoritativeAll = [...(input.manual ?? []), ...(input.awesome ?? []), ...registryMappings(input.packages)];
  const authoritative = authoritativeAll.filter((pair) => repos.has(pair.repoId));
  // A package whose repository is claimed by an authoritative source must not
  // be reassigned to a similarly named repo by the heuristic pass. Reserve it
  // even when its owner is outside this scan's corpus.
  const reservedPackageNames = new Set(authoritativeAll.map((pair) => pair.npmName));

  const byRepo = new Map<string, MappingRow[]>();
  const push = (pair: MappingPair): void => {
    if (!repos.has(pair.repoId)) return;
    const list = byRepo.get(pair.repoId) ?? [];
    if (list.some((row) => row.npmName === pair.npmName)) return;
    list.push({ repoId: pair.repoId, npmName: pair.npmName, confidence: pair.confidence, source: pair.source });
    byRepo.set(pair.repoId, list);
  };
  for (const pair of authoritative) push(pair);

  const ambiguous: { repoId: string; candidates: string[] }[] = [];
  const packageNames = [...new Set(input.packages.map((pkg) => pkg.name))];
  for (const repoId of repos) {
    if (byRepo.has(repoId)) continue;
    const scored = packageNames
      .filter((name) => !reservedPackageNames.has(name))
      .map((name) => ({ name, confidence: heuristicConfidence(repoId, name) }))
      .filter((candidate) => candidate.confidence >= floor)
      .sort((a, b) => b.confidence - a.confidence || a.name.localeCompare(b.name));
    const best = scored[0];
    if (!best) continue;
    const ties = scored.filter((candidate) => candidate.confidence === best.confidence);
    if (ties.length > 1) ambiguous.push({ repoId, candidates: ties.map((tie) => tie.name) });
    push({ repoId, npmName: best.name, confidence: best.confidence, source: 'heuristic' });
  }

  const mapping = [...byRepo.values()].flat().sort((a, b) => a.repoId.localeCompare(b.repoId) || b.confidence - a.confidence);
  const unmatched = [...repos].filter((repoId) => !byRepo.has(repoId)).sort();
  void input.now;
  return { mapping, unmatched, ambiguous };
}

export interface IndexedMappingInput {
  repoIds: readonly string[];
  packages: readonly NpmPackageInfo[];
  manual?: readonly MappingPair[];
  awesome?: readonly MappingPair[];
  packageJson?: readonly MappingPair[];
  existing?: readonly MappingRow[];
  repoStars?: ReadonlyMap<string, number>;
  heuristicFloor?: number; // 0.85 by default
  now?: string;
}

export interface PackageHintRepo {
  id: string;
  pkgName?: string | null;
  pkgRepository?: string | null;
}

/** Names too generic to identify one repo; they never enter the stem indexes
 * (otherwise a single package would claim hundreds of similarly named repos). */
const GENERIC_PACKAGE_NAMES = new Set(['dsh', 'plugin', 'plugins', 'dsh-plugin', 'dsh-plugins']);

const MAX_TOKEN_CANDIDATES = 40;
const DEFAULT_INDEXED_FLOOR = 0.85;

function appendIndex(index: Map<string, string[]>, key: string, name: string): void {
  const list = index.get(key);
  if (list) list.push(name);
  else index.set(key, [name]);
}

/** Map a package.json hint back to its repo. Only accepts the hint when the
 * declared repository resolves to the same repo id, which rejects monorepo
 * sub-packages and unrelated packages that merely reuse a name. */
export function packageJsonMappings(repos: readonly PackageHintRepo[]): MappingPair[] {
  const pairs: MappingPair[] = [];
  for (const repo of repos) {
    const npmName = repo.pkgName ?? '';
    if (!npmName) continue;
    const repoId = normalizeRepoId(repo.id);
    const declared = repoFromRepositoryUrl(repo.pkgRepository ?? null);
    if (!declared || declared !== repoId) continue;
    pairs.push({ repoId, npmName, confidence: 1, source: 'registry' });
  }
  return pairs;
}

/** Keep at most one repo per package: manual rows are an explicit exception
 * and all survive; otherwise the row with the highest confidence, then the
 * most stars, then the lowest repo id wins. Input order is preserved. */
export function enforceOnePackageOneRepo(
  mapping: readonly MappingRow[],
  repoStars?: ReadonlyMap<string, number>,
): MappingRow[] {
  const groups = new Map<string, { row: MappingRow; index: number }[]>();
  mapping.forEach((row, index) => {
    const entry = { row, index };
    const list = groups.get(row.npmName);
    if (list) list.push(entry);
    else groups.set(row.npmName, [entry]);
  });
  const keep = new Set<number>();
  for (const list of groups.values()) {
    const manual = list.filter((entry) => entry.row.source === 'manual');
    if (manual.length) {
      for (const entry of manual) keep.add(entry.index);
      continue;
    }
    let best = list[0];
    if (!best) continue;
    for (const entry of list) {
      if (compareMappingRows(entry.row, best.row, repoStars) < 0) best = entry;
    }
    keep.add(best.index);
  }
  return mapping.filter((_row, index) => keep.has(index));
}

function compareMappingRows(a: MappingRow, b: MappingRow, repoStars?: ReadonlyMap<string, number>): number {
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  const aStars = repoStars?.get(a.repoId) ?? 0;
  const bStars = repoStars?.get(b.repoId) ?? 0;
  if (aStars !== bStars) return bStars - aStars;
  return a.repoId.localeCompare(b.repoId);
}

/** Index-driven mapping build: authoritative sources first, then existing rows
 * that pass the trim floor, then heuristics for still-uncovered repos. The
 * heuristic pass looks candidates up in inverted stem/prefix/token indexes
 * instead of scoring every repo against every package. A tie at the top score
 * is reported as ambiguous and skipped rather than resolved arbitrarily. */
export function buildMappingsIndexed(input: IndexedMappingInput): MappingResult {
  const repos = new Set(input.repoIds.map(normalizeRepoId));
  const floor = input.heuristicFloor ?? DEFAULT_INDEXED_FLOOR;

  const authoritativeAll = [
    ...(input.manual ?? []),
    ...(input.awesome ?? []),
    ...(input.packageJson ?? []),
    ...registryMappings(input.packages),
  ];
  // A package claimed by any authoritative source is off limits to heuristics,
  // even when its owner is outside this corpus.
  const reservedPackageNames = new Set(authoritativeAll.map((pair) => pair.npmName));

  const byRepo = new Map<string, MappingRow[]>();
  const seen = new Set<string>();
  const addRow = (row: MappingRow): void => {
    if (!row.npmName) return;
    const repoId = normalizeRepoId(row.repoId);
    if (!repos.has(repoId)) return;
    const key = `${repoId}\u0000${row.npmName}`;
    if (seen.has(key)) return;
    seen.add(key);
    const normalized: MappingRow = { repoId, npmName: row.npmName, confidence: row.confidence, source: row.source };
    const list = byRepo.get(repoId);
    if (list) list.push(normalized);
    else byRepo.set(repoId, [normalized]);
  };
  for (const pair of authoritativeAll) addRow(pair);
  for (const row of input.existing ?? []) {
    if (row.source === 'heuristic' && row.confidence < floor) continue;
    addRow(row);
  }

  // Inverted indexes: exact stem, 4/6-char prefixes, and stem tokens. Generic
  // package names are skipped entirely so they cannot match on exact stem.
  const exactStem = new Map<string, string[]>();
  const prefix4 = new Map<string, string[]>();
  const prefix6 = new Map<string, string[]>();
  const tokenIndex = new Map<string, string[]>();
  const packageNames = [...new Set(input.packages.map((pkg) => pkg.name))];
  for (const name of packageNames) {
    const stem = normalizePackageStem(name);
    if (!stem) continue;
    if (GENERIC_PACKAGE_NAMES.has(name.toLowerCase()) || GENERIC_PACKAGE_NAMES.has(stem)) continue;
    appendIndex(exactStem, stem, name);
    const p4 = stem.slice(0, 4);
    if (p4.length >= 4) appendIndex(prefix4, p4, name);
    const p6 = stem.slice(0, 6);
    if (p6.length >= 6) appendIndex(prefix6, p6, name);
    for (const token of stem.split('-')) {
      if (token.length >= 3) appendIndex(tokenIndex, token, name);
    }
  }

  const candidatesFor = (repoId: string): string[] => {
    const stem = normalizeRepoStem(repoId);
    if (!stem) return [];
    const candidates = new Set<string>();
    for (const name of exactStem.get(stem) ?? []) candidates.add(name);
    for (const name of prefix4.get(stem.slice(0, 4)) ?? []) candidates.add(name);
    for (const name of prefix6.get(stem.slice(0, 6)) ?? []) candidates.add(name);
    for (const token of stem.split('-')) {
      if (token.length < 3) continue;
      for (const name of (tokenIndex.get(token) ?? []).slice(0, MAX_TOKEN_CANDIDATES)) candidates.add(name);
    }
    return [...candidates];
  };

  const ambiguous: { repoId: string; candidates: string[] }[] = [];
  for (const repoId of [...repos].sort()) {
    if (byRepo.has(repoId)) continue;
    const scored = candidatesFor(repoId)
      .filter((name) => !reservedPackageNames.has(name))
      .map((name) => ({ npmName: name, confidence: heuristicConfidence(repoId, name) }))
      .filter((candidate) => candidate.confidence >= floor);
    if (!scored.length) continue;
    const best = scored.reduce((left, right) => (right.confidence > left.confidence ? right : left));
    const ties = scored.filter((candidate) => candidate.confidence === best.confidence);
    if (ties.length > 1) {
      ambiguous.push({ repoId, candidates: ties.map((tie) => tie.npmName).sort((a, b) => a.localeCompare(b)) });
      continue;
    }
    addRow({ repoId, npmName: best.npmName, confidence: best.confidence, source: 'heuristic' });
  }

  const enforced = enforceOnePackageOneRepo([...byRepo.values()].flat(), input.repoStars);
  const mapping = [...enforced].sort((a, b) => a.repoId.localeCompare(b.repoId) || b.confidence - a.confidence);
  const covered = new Set(mapping.map((row) => row.repoId));
  const unmatched = [...repos].filter((repoId) => !covered.has(repoId)).sort();
  void input.now;
  return { mapping, unmatched, ambiguous };
}

/** Primary package per repo: highest confidence, then manual first. */
export function primaryPackage(rows: readonly MappingRow[]): MappingRow | null {
  let best: MappingRow | null = null;
  const rank = (source: MappingRow['source']): number => (source === 'manual' ? 3 : source === 'registry' ? 2 : source === 'awesome' ? 2 : 1);
  for (const row of rows) {
    if (!best || row.confidence > best.confidence || (row.confidence === best.confidence && rank(row.source) > rank(best.source))) best = row;
  }
  return best;
}
