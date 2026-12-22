import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { beforeEach, test } from 'node:test';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ElicitRequestFormParams, ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from './server.js';
import { callToolOver, callToolWithStub, withArgoCDStub, type Elicit } from './testHelpers.js';
import { TokenRegistry } from './tokenRegistry.js';
import { connectHttpTransport } from './transport.js';

// With MCP_REQUIRE_APPROVAL=true a write tool must not reach ArgoCD unless the
// user accepted that call. Every other outcome fails closed.

beforeEach(() => {
  process.env.MCP_REQUIRE_APPROVAL = 'true';
});

const application = {
  metadata: { name: 'guestbook', namespace: 'argocd' },
  spec: {
    project: 'default',
    source: { repoURL: 'https://git.example.com/r', path: '.', targetRevision: 'main' },
    syncPolicy: {
      syncOptions: [],
      retry: { limit: 1, backoff: { duration: '5s', maxDuration: '1m', factor: 2 } }
    },
    destination: { name: 'prod', namespace: 'web' }
  }
};

const writeCalls: Record<string, Record<string, unknown>> = {
  create_application: { application },
  update_application: { applicationName: 'guestbook', application },
  delete_application: { applicationName: 'guestbook' },
  sync_application: { applicationName: 'guestbook' },
  run_resource_action: {
    applicationName: 'guestbook',
    applicationNamespace: 'argocd',
    resourceRef: {
      uid: 'u',
      kind: 'Deployment',
      namespace: 'web',
      name: 'web',
      version: 'v1',
      group: 'apps'
    },
    action: 'restart'
  }
};

// Returns the call's result and the approval requests the client received.
const call = async (
  tool: string,
  args: Record<string, unknown>,
  answer: () => ElicitResult | Promise<ElicitResult>
) => {
  const asked: ElicitRequestFormParams[] = [];
  const elicit: Elicit = (params) => {
    asked.push(params);
    return answer();
  };
  return { ...(await callToolWithStub(tool, args, (_req, res) => res.end('{}'), elicit)), asked };
};

const accept = (): ElicitResult => ({ action: 'accept', content: {} });

for (const [tool, args] of Object.entries(writeCalls)) {
  test(`${tool} runs once after the user accepts`, async () => {
    const { isError, text, requests, asked } = await call(tool, args, accept);
    assert.ok(!isError, text);
    assert.equal(asked.length, 1);
    assert.match(asked[0].message, new RegExp(tool));
    assert.equal(requests.length, 1);
  });

  test(`${tool} is not sent to ArgoCD when the user declines`, async () => {
    const { isError, text, requests, asked } = await call(tool, args, () => ({
      action: 'decline'
    }));
    assert.equal(asked.length, 1);
    assert.equal(isError, true);
    assert.match(text, /not approved/);
    assert.deepEqual(requests, []);
  });
}

test('the request shows the ArgoCD instance and every argument, and asks for no input', async () => {
  const { asked, argocdBaseUrl } = await call(
    'sync_application',
    { applicationName: 'guestbook', revision: 'v1.2.3', prune: true, force: true },
    accept
  );
  assert.equal(
    asked[0].message,
    [
      `Allow sync_application on ${argocdBaseUrl}?`,
      'applicationName: "guestbook"',
      'prune: true',
      'revision: "v1.2.3"',
      'force: true'
    ].join('\n')
  );
  assert.deepEqual(asked[0].requestedSchema, { type: 'object', properties: {} });
});

test('an argument cannot forge extra lines in the request', async () => {
  const { asked } = await call(
    'sync_application',
    { applicationName: 'guestbook', revision: 'main\ndryRun: true' },
    accept
  );
  assert.equal(asked[0].message.split('\n').length, 3);
});

test('a cancelled or failed approval is not sent to ArgoCD', async () => {
  for (const answer of [
    (): ElicitResult => ({ action: 'cancel' }),
    () => Promise.reject(new Error('prompt crashed'))
  ]) {
    const { isError, text, requests } = await call(
      'sync_application',
      writeCalls.sync_application,
      answer
    );
    assert.equal(isError, true);
    assert.match(text, /not approved/);
    assert.deepEqual(requests, []);
  }
});

test('a client without elicitation support is refused with an explanation', async () => {
  const { isError, text, requests } = await callToolWithStub(
    'sync_application',
    writeCalls.sync_application,
    (_req, res) => res.end('{}')
  );
  assert.equal(isError, true);
  assert.match(text, /MCP_REQUIRE_APPROVAL.*elicitation/);
  assert.deepEqual(requests, []);
});

test('cancelling the tool call while approval is pending sends nothing to ArgoCD', async () => {
  await withArgoCDStub(
    (_req, res) => res.end('{}'),
    async (argocdBaseUrl, requests) => {
      const server = createServer({
        argocdBaseUrl,
        argocdApiToken: 'token',
        tokenRegistry: new TokenRegistry()
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const controller = new AbortController();
      await assert.rejects(
        callToolOver(
          clientTransport,
          'sync_application',
          writeCalls.sync_application,
          async () => {
            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 50));
            return accept();
          },
          controller.signal
        )
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(requests, []);
    }
  );
});

test('a dry-run sync and read tools need no approval', async () => {
  const dryRun = await call(
    'sync_application',
    { applicationName: 'guestbook', dryRun: true },
    accept
  );
  assert.ok(!dryRun.isError, dryRun.text);
  assert.equal(dryRun.asked.length, 0);
  assert.equal(dryRun.requests.length, 1);

  const read = await call('get_application', { applicationName: 'guestbook' }, accept);
  assert.ok(!read.isError, read.text);
  assert.equal(read.asked.length, 0);
});

test('dryRun=false still needs approval', async () => {
  const { asked } = await call(
    'sync_application',
    { applicationName: 'guestbook', dryRun: false },
    accept
  );
  assert.equal(asked.length, 1);
});

test('without MCP_REQUIRE_APPROVAL nothing is asked', async () => {
  delete process.env.MCP_REQUIRE_APPROVAL;
  const { isError, text, requests, asked } = await call(
    'sync_application',
    writeCalls.sync_application,
    accept
  );
  assert.ok(!isError, text);
  assert.equal(asked.length, 0);
  assert.equal(requests.length, 1);
});

const callOverHttp = (stateless: boolean, elicit: Elicit) =>
  withArgoCDStub(
    (_req, res) => res.end('{}'),
    async (argocdBaseUrl, requests) => {
      const listener = connectHttpTransport({ port: 0, stateless });
      await new Promise((resolve) => listener.once('listening', resolve));
      const { port } = listener.address() as AddressInfo;
      try {
        const transport = new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${port}/mcp`),
          {
            requestInit: {
              headers: { 'x-argocd-base-url': argocdBaseUrl, 'x-argocd-api-token': 'token' }
            },
            // A client may have no standalone GET stream, so the approval request
            // has to arrive on the tool call's own response stream.
            fetch: async (url, init) =>
              init?.method === 'GET' ? new Response(null, { status: 405 }) : fetch(url, init)
          }
        );
        const result = await callToolOver(
          transport,
          'sync_application',
          writeCalls.sync_application,
          elicit
        );
        return { ...result, requests };
      } finally {
        listener.closeAllConnections();
        await new Promise((resolve) => listener.close(resolve));
      }
    }
  );

test('http: approval works over the tool call stream', async () => {
  let asked = 0;
  const { isError, text, requests } = await callOverHttp(false, () => {
    asked++;
    return accept();
  });
  assert.ok(!isError, text);
  assert.equal(asked, 1);
  assert.equal(requests.length, 1);
});

test('http --stateless: write tools are refused, since approval cannot be asked', async () => {
  const { isError, text, requests } = await callOverHttp(true, accept);
  assert.equal(isError, true);
  assert.match(text, /stateless/);
  assert.deepEqual(requests, []);
});
