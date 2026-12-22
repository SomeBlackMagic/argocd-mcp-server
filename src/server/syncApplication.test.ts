import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from './server.js';
import { TokenRegistry } from './tokenRegistry.js';

// These tests drive sync_application through a real MCP client, so arguments
// pass the tool's input schema, and capture the request a stand-in ArgoCD API
// receives. The expected bodies follow ArgoCD's Go ApplicationSyncRequest, which
// the API server decodes with encoding/json. The generated argocd.d.ts differs
// from it in places (hook.force, sourcePositions).

type CapturedRequest = { method?: string; url?: string; body: unknown };

const callSync = async (args: Record<string, unknown>) => {
  const requests: CapturedRequest[] = [];
  const argocd = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      res.setHeader('Content-Type', 'application/json');
      res.end('{"metadata":{"name":"guestbook"}}');
    });
  });
  await new Promise<void>((resolve) => argocd.listen(0, '127.0.0.1', resolve));

  const server = createServer({
    argocdBaseUrl: `http://127.0.0.1:${(argocd.address() as AddressInfo).port}`,
    argocdApiToken: 'token',
    tokenRegistry: new TokenRegistry()
  });
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({
      name: 'sync_application',
      arguments: { applicationName: 'guestbook', ...args }
    });
    const text = (result.content as { text: string }[]).map((c) => c.text).join('\n');
    return { isError: result.isError, text, requests };
  } finally {
    await client.close();
    argocd.closeAllConnections();
    await new Promise((resolve) => argocd.close(resolve));
  }
};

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
