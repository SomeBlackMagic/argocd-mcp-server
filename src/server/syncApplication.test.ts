import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callToolWithStub } from './testHelpers.js';

// The expected bodies follow ArgoCD's Go ApplicationSyncRequest, which the API
// server decodes with encoding/json. The generated argocd.d.ts differs from it
// in places (hook.force, sourcePositions).

const callSync = (args: Record<string, unknown>) =>
  callToolWithStub('sync_application', { applicationName: 'guestbook', ...args }, (_req, res) =>
    res.end('{"metadata":{"name":"guestbook"}}')
  );

const assertBody = async (args: Record<string, unknown>, expected: unknown) => {
  const { isError, text, requests } = await callSync(args);
  assert.ok(!isError, text);
  assert.deepEqual(requests, [
    { method: 'POST', url: '/api/v1/applications/guestbook/sync', body: expected }
  ]);
};

const assertRejected = async (args: Record<string, unknown>, message: RegExp) => {
  const { isError, text, requests } = await callSync(args);
  assert.equal(isError, true, 'the call is rejected');
  assert.match(text, message);
  assert.deepEqual(requests, [], 'no sync is started');
};

test('sync without options sends no body', async () => {
  await assertBody({}, undefined);
});

test('scalar options are passed through, including explicit false', async () => {
  await assertBody(
    { applicationNamespace: 'team-a', dryRun: true, prune: false, revision: 'v1.2.3' },
    { appNamespace: 'team-a', dryRun: true, prune: false, revision: 'v1.2.3' }
  );
});

test('syncOptions are wrapped in an items object', async () => {
  await assertBody(
    { syncOptions: ['CreateNamespace=true', 'ServerSideApply=true'] },
    { syncOptions: { items: ['CreateNamespace=true', 'ServerSideApply=true'] } }
  );
});

test('resources limit the sync to the selected resources', async () => {
  const resources = [
    { group: 'apps', kind: 'Deployment', name: 'web', namespace: 'prod' },
    { kind: 'ConfigMap', name: 'settings' }
  ];
  await assertBody({ resources }, { resources });
});

test('an empty resources list is rejected, since ArgoCD would sync everything', async () => {
  await assertRejected({ resources: [] }, /resources/);
});

test('strategy selects apply or hook', async () => {
  await assertBody({ strategy: 'apply' }, { strategy: { apply: {} } });
  await assertBody({ strategy: 'hook' }, { strategy: { hook: {} } });
  await assertRejected({ strategy: 'replace' }, /strategy/);
});

test('force is set directly on the chosen strategy', async () => {
  await assertBody({ strategy: 'apply', force: true }, { strategy: { apply: { force: true } } });
  await assertBody({ strategy: 'hook', force: true }, { strategy: { hook: { force: true } } });
});

test('force without a strategy uses hook, like the argocd CLI', async () => {
  await assertBody({ force: true }, { strategy: { hook: { force: true } } });
});

test('force=false alone does not override the strategy', async () => {
  await assertBody({ force: false }, undefined);
});

test('retryStrategy is passed through', async () => {
  const retryStrategy = { limit: 3, backoff: { duration: '5s', factor: 2, maxDuration: '3m' } };
  await assertBody({ retryStrategy }, { retryStrategy });
  await assertBody({ retryStrategy: { limit: 0 } }, { retryStrategy: { limit: 0 } });
});

test('revisions and sourcePositions are passed together, positions as numbers', async () => {
  await assertBody(
    { revisions: ['v1', 'main'], sourcePositions: [1, 3] },
    { revisions: ['v1', 'main'], sourcePositions: [1, 3] }
  );
});

test('revisions and sourcePositions must pair up', async () => {
  const message = /revisions and sourcePositions/;
  await assertRejected({ revisions: ['v1'] }, message);
  await assertRejected({ sourcePositions: [1] }, message);
  await assertRejected({ revisions: ['v1'], sourcePositions: [1, 2] }, message);
});

test('sourcePositions are 1-based', async () => {
  await assertRejected({ revisions: ['v1'], sourcePositions: [0] }, /sourcePositions/);
});
