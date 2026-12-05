import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { runDiscover, runScan } from '../../src/core/scan.ts';
import { HttpClient } from '../../src/core/http.ts';
import {
  getRepo,
  snapshotNpmRows,
  snapshotsForDate,
  upsertNpmPackage,
} from '../../src/core/storage.ts';
import { bodyOf, githubNode, response, scriptedFetch } from './fake-http.ts';
import { seedRepo, tempDb, work } from './helpers.ts';

const NOW = new Date('2026-10-29T12:00:00.000Z');
const DAY2 = new Date('2026-10-30T12:00:00.000Z');
const REPO = 'alice/inc';
const NEW_REPO = 'alice/new';
const PACKAGE = 'dsh-inc';

function client(fetchImpl: typeof globalThis.fetch): HttpClient {
  return new HttpClient({ fetch: fetchImpl, retries: 0, sleep: async () => {} });
}

function searchEnvelope(nodes: Record<string, unknown>[]): Response {
  return response({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
}

function packageJson(name: string, repository: string): { text: string } {
  return { text: JSON.stringify({ name, repository }) };
}

interface RouterOptions {
  /** Repos returned by the incremental `created:>=...` search. */
  discovered?: Record<string, unknown>[];
  /** When true, the refresh query reports the same stars on every run. */
  stable?: boolean;
}

function router(options: RouterOptions = {}): (url: string, init: RequestInit) => Response {
  return (url, init) => {
    if (url === 'https://api.github.com/graphql') {
      const body = bodyOf(init);
      const query = String(body.query);
      const variables = body.variables as Record<string, unknown>;
      if (query.includes('EcoRefresh')) {
        const ids = (variables.ids as string[]) ?? [];
        return response({
          data: {
            nodes: ids.map((id) =>
              githubNode(REPO, {
                id,
                stargazerCount: options.stable ? 10 : 123,
                pushedAt: '2026-10-29T00:00:00Z',
                packageJson: packageJson(PACKAGE, `https://github.com/${REPO}`),
              }),
            ),
          },
        });
      }
      if (query.includes('EcoDetails')) {
        const ids = (variables.ids as string[]) ?? [];
        return response({
          data: {
            nodes: ids.map((id) =>
              githubNode(NEW_REPO, {
                id,
                workflows: { entries: [{ name: 'ci.yml' }] },
                testdir: null,
                testsdir: null,
                mentionableUsers: { totalCount: 1 },
                recentIssues: { nodes: [] },
                packageJson: null,
              }),
            ),
          },
        });
      }
      if (query.includes('EcoSearch')) {
        return searchEnvelope(options.discovered ?? []);
      }
      return response({ errors: [{ message: 'unknown query' }] });
    }
    if (url.includes('registry.npmjs.org/-/v1/search')) {
      const from = Number(/[?&]from=(\d+)/.exec(url)?.[1] ?? '0');
      if (from !== 0) return response({ objects: [] });
      return response({
        objects: [
          {
            package: {
              name: PACKAGE,
              version: '1.0.0',
              keywords: ['dsh-plugin'],
              links: { repository: `https://github.com/${REPO}` },
              downloads: { weekly: 42 },
            },
          },
        ],
      });
    }
    if (url.includes('api.npmjs.org/downloads/point/')) {
      if (url.includes('2026-10-15:2026-10-21')) return response({ [PACKAGE]: { downloads: 20 } });
      return response({ [PACKAGE]: { downloads: 42 } });
    }
    if (url.includes('api.npmjs.org/downloads/range/')) {
      return response({
        downloads: Array.from({ length: 14 }, (_, index) => ({
          day: `2026-10-${String(index + 15).padStart(2, '0')}`,
          downloads: index + 1,
        })),
      });
    }
    return response('not found', { status: 404 });
  };
}

function dataDir(tag: string): string {
  return join(work, `inc-${tag}-${Math.random().toString(36).slice(2)}`);
}

test('incremental scan refreshes candidates, discovers new repos and writes package snapshots', async () => {
  const { db } = tempDb();
  seedRepo(db, REPO, { nodeId: `node-${REPO}`, pushedAt: '2026-10-28T18:00:00.000Z', stars: 10 });
  const scripted = scriptedFetch(router({ discovered: [githubNode(NEW_REPO, { id: `node-${NEW_REPO}` })] }));

  const report = await runScan(db, {
    dataDir: dataDir('basic'),
    token: 'tok',
    now: NOW,
    mode: 'incremental',
    since: '1d',
    skipReleases: true,
    http: client(scripted.fetch),
  });

  assert.equal(report.status, 'ok', report.errors.join(' | '));
  assert.equal(report.mode, 'incremental');
  assert.ok(report.stages.some((stage) => stage.stage === 'refresh'), 'incremental runs a refresh stage');

  assert.equal(getRepo(db, REPO)?.stars, 123, 'refresh writes the new star count');
  assert.ok(getRepo(db, NEW_REPO), 'discovery adds the newly created repo');

  const npmRows = snapshotNpmRows(db, '2026-10-29');
  const mapped = npmRows.find((row) => row.repoId === REPO && row.npmName === PACKAGE);
  assert.ok(mapped, 'a package-level snapshot row exists for the mapped package');
  assert.equal(mapped?.weekly, 42);
  assert.equal(mapped?.prev, 20);

  const latest = db.raw.prepare('SELECT COUNT(*) AS n FROM latest_snapshots').get() as { n: number };
  assert.equal(latest.n, 2, 'latest_snapshots materialises every repo');

  const searchCalls = scripted.calls.filter((call) => {
    if (call.url !== 'https://api.github.com/graphql') return false;
    const body = bodyOf(call.init);
    return String(body.query).includes('EcoSearch');
  });
  assert.ok(searchCalls.length >= 1);
  assert.ok(
    searchCalls.every((call) => String((bodyOf(call.init).variables as Record<string, unknown>).q).includes('created:>=')),
    'incremental discovery only searches repos created inside the window',
  );
});

test('an unchanged second day materialises the new date without a second snapshot row', async () => {
  const { db } = tempDb();
  seedRepo(db, REPO, { nodeId: `node-${REPO}`, pushedAt: '2026-10-28T18:00:00.000Z', stars: 10 });
  const scripted = scriptedFetch(router({ stable: true, discovered: [] }));

  const day1 = await runScan(db, {
    dataDir: dataDir('day1'),
    token: 'tok',
    now: NOW,
    mode: 'incremental',
    since: '1d',
    skipReleases: true,
    http: client(scripted.fetch),
  });
  assert.equal(day1.status, 'ok', day1.errors.join(' | '));
  assert.equal((db.raw.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number }).n, 1);

  const day2 = await runScan(db, {
    dataDir: dataDir('day2'),
    token: 'tok',
    now: DAY2,
    mode: 'incremental',
    since: '1d',
    skipReleases: true,
    http: client(scripted.fetch),
  });
  assert.equal(day2.status, 'ok', day2.errors.join(' | '));

  const total = db.raw.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number };
  assert.equal(total.n, 1, 'unchanged facts do not add another historical snapshot');
  const latest = db.raw.prepare('SELECT scan_date AS date FROM latest_snapshots WHERE repo_id = ?').get(REPO) as
    | { date: string }
    | undefined;
  assert.equal(latest?.date, '2026-10-30', 'the materialised date advances');
  assert.ok(
    snapshotsForDate(db, '2026-10-30').some((row) => row.repoId === REPO),
    'the repo is still served for the new date',
  );
});

test('runDiscover adds new repos and advances the corpus watermark', async () => {
  const { db } = tempDb();
  seedRepo(db, 'alice/a', { stars: 1 });
  const scripted = scriptedFetch(
    router({
      discovered: [githubNode('alice/a', { id: 'node-alice/a' }), githubNode('alice/b', { id: 'node-alice/b' })],
    }),
  );

  const report = await runDiscover(db, { token: 'tok', now: NOW, http: client(scripted.fetch) });

  assert.equal(report.via, 'graphql');
  assert.equal(report.complete, true);
  assert.equal(report.found, 2);
  assert.equal(report.added, 1, 'only alice/b is new');
  assert.equal(report.updated, 1, 'alice/a already existed');
  assert.ok(getRepo(db, 'alice/b'));
  const watermark = db.raw.prepare("SELECT value FROM meta WHERE key = 'corpus-watermark'").get() as
    | { value: string }
    | undefined;
  assert.equal(watermark?.value, '2026-10-29');
});

test('fresh download stats are not fetched again during an incremental scan', async () => {
  const { db } = tempDb();
  seedRepo(db, REPO, { nodeId: `node-${REPO}`, pushedAt: '2026-10-28T18:00:00.000Z', stars: 10 });
  upsertNpmPackage(db, { name: PACKAGE, weekly: 42, prev: 20, growthPct: null, fetchedAt: NOW.toISOString() });
  const scripted = scriptedFetch(router({ stable: true, discovered: [] }));

  const report = await runScan(db, {
    dataDir: dataDir('ttl'),
    token: 'tok',
    now: NOW,
    mode: 'incremental',
    since: '1d',
    skipReleases: true,
    http: client(scripted.fetch),
  });

  assert.equal(report.status, 'ok', report.errors.join(' | '));
  assert.equal(report.npmPackages, 1);
  assert.equal(
    scripted.calls.filter((call) => call.url.includes('api.npmjs.org/downloads')).length,
    0,
    'the TTL keeps a fresh package from being downloaded again',
  );
});
