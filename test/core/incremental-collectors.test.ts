import assert from 'node:assert/strict';
import { test } from 'node:test';

import { refreshReposByIds } from '../../src/core/collectors/github.ts';
import { searchPackages } from '../../src/core/collectors/npm.ts';
import { HttpClient } from '../../src/core/http.ts';
import { bodyOf, githubNode, response, scriptedFetch } from './fake-http.ts';

function client(fetchImpl: typeof globalThis.fetch): HttpClient {
  return new HttpClient({ fetch: fetchImpl, retries: 0, sleep: async () => {} });
}

const PACKAGE_JSON = { text: '{"name":"pkg-a","repository":"https://github.com/o/r"}' };

test('refreshReposByIds batches 150 repos into two GraphQL calls and parses package.json', async () => {
  const scripted = scriptedFetch((url, init) => {
    assert.match(url, /\/graphql$/);
    const body = bodyOf(init);
    assert.match(String(body.query), /EcoRefresh/);
    const variables = body.variables as { ids: string[] };
    return response({
      data: {
        nodes: variables.ids.map((id) => githubNode('o/r', { id, packageJson: PACKAGE_JSON })),
      },
    });
  });
  const repos = Array.from({ length: 150 }, (_, index) => ({
    id: `owner/repo-${index}`,
    nodeId: `node-${index}`,
  }));

  const result = await refreshReposByIds(client(scripted.fetch), repos, { token: 'tok' });

  assert.equal(scripted.calls.length, 2, '100 + 50 fit in two batches');
  assert.equal(result.batches, 2);
  assert.deepEqual(result.errors, []);
  assert.equal(result.repos.length, 150);

  const firstIds = (bodyOf(scripted.calls[0]!.init).variables as { ids: string[] }).ids;
  const secondIds = (bodyOf(scripted.calls[1]!.init).variables as { ids: string[] }).ids;
  assert.equal(firstIds.length, 100);
  assert.equal(secondIds.length, 50);

  assert.deepEqual(
    result.repos.map((repo) => repo.id),
    repos.map((repo) => repo.id),
  );
  for (const [index, repo] of result.repos.entries()) {
    assert.equal(repo.nodeId, `node-${index}`);
    assert.equal(repo.pkgName, 'pkg-a');
    assert.equal(repo.pkgRepository, 'https://github.com/o/r');
    // The refresh query has no CI/test/contributor fields, so they stay unmeasured.
    assert.equal(repo.ci, null);
    assert.equal(repo.testsCount, null);
    assert.equal(repo.contributors, null);
    assert.equal(repo.issueCloseHours, null);
  }
});

test('refreshReposByIds records a failed batch and keeps the repos from earlier batches', async () => {
  let call = 0;
  const scripted = scriptedFetch((_url, init) => {
    call++;
    if (call === 2) return response('graphql down', { status: 500 });
    const variables = bodyOf(init).variables as { ids: string[] };
    return response({ data: { nodes: variables.ids.map((id) => githubNode('o/r', { id })) } });
  });
  const repos = Array.from({ length: 150 }, (_, index) => ({
    id: `owner/repo-${index}`,
    nodeId: `node-${index}`,
  }));

  const result = await refreshReposByIds(client(scripted.fetch), repos, { token: 'tok' });

  assert.equal(result.batches, 2);
  assert.equal(result.repos.length, 100, 'the first batch is still returned');
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0] ?? '', /refresh batch 2/);
});

test('npm search reuses a cache entry instead of refetching the same page', async () => {
  const scripted = scriptedFetch((url) => {
    const from = Number(/[?&]from=(\d+)/.exec(url)?.[1] ?? '0');
    if (from === 0) {
      return response({
        objects: [
          { package: { name: 'cache-a', links: { repository: 'https://github.com/a/a' } } },
          { package: { name: 'cache-b' } },
        ],
      });
    }
    return response({ objects: [{ package: { name: 'cache-c' } }] });
  });
  const store = new Map<string, string>();
  const cache = {
    get: (key: string): string | null => store.get(key) ?? null,
    put: (key: string, body: string): void => {
      store.set(key, body);
    },
  };
  const options = { keywords: ['kw'], pageSize: 2, maxPages: 5, cache };

  const first = await searchPackages(client(scripted.fetch), options);
  const requestsAfterFirst = scripted.calls.length;
  assert.deepEqual(first.packages.map((pkg) => pkg.name), ['cache-a', 'cache-b', 'cache-c']);
  assert.deepEqual(first.errors, []);
  assert.equal(requestsAfterFirst, 2, 'two pages were fetched once');
  assert.ok(store.size > 0);
  assert.ok(
    [...store.keys()].every((key) => key.startsWith('npm-search:')),
    [...store.keys()].join(','),
  );

  const second = await searchPackages(client(scripted.fetch), options);
  assert.equal(scripted.calls.length, requestsAfterFirst, 'the cached pages make no HTTP calls');
  assert.deepEqual(
    second.packages.map((pkg) => pkg.name),
    first.packages.map((pkg) => pkg.name),
  );
  assert.deepEqual(second.errors, []);
});
