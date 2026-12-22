import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { callToolOver, cliConfig, tempCliConfig, withArgoCDStub } from './testHelpers.js';
import { connectHttpTransport, connectSSETransport } from './transport.js';

// These run the real transports against a stand-in ArgoCD, with the credentials
// taken from an argocd CLI config (ARGOCD_CONTEXT).

const INBOUND_TOKEN = 'inbound-secret';

// Empty rather than absent, so a developer's .env cannot fill them in.
const contextEnv = (configPath: string) => ({
  ARGOCD_CONTEXT: 'prod',
  ARGOCD_CONFIG_PATH: configPath,
  ARGOCD_API_TOKEN: '',
  ARGOCD_BASE_URL: '',
  ARGOCD_TOKEN_REGISTRY_PATH: ''
});

const setEnv = (t: TestContext, values: Record<string, string>) => {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
};

const stubConfig = (t: TestContext, baseUrl: string) =>
  tempCliConfig(t, cliConfig({ server: new URL(baseUrl).host, plainText: true }));

const ENTRY = ['--import', 'tsx', 'src/index.ts'];

test('stdio: tool calls use the server and token of the context', async (t) => {
  const sent: (string | undefined)[] = [];
  await withArgoCDStub(
    (_, res) => {
      sent.push(res.req.headers.authorization);
      res.end('{"items":[]}');
    },
    async (baseUrl) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [...ENTRY, 'stdio'],
        env: { ...(process.env as Record<string, string>), ...contextEnv(stubConfig(t, baseUrl)) },
        stderr: 'ignore'
      });
      const result = await callToolOver(transport, 'list_applications', {});
      assert.equal(result.isError, false, result.text);
      assert.deepEqual(sent, ['Bearer context-token']);
    }
  );
});

test('http: tool calls use the context, and its token stays with its server', async (t) => {
  const sent: (string | undefined)[] = [];
  await withArgoCDStub(
    (_, res) => {
      sent.push(res.req.headers.authorization);
      res.end('{"items":[]}');
    },
    async (baseUrl) => {
      setEnv(t, contextEnv(stubConfig(t, baseUrl)));
      const server = connectHttpTransport({ port: 0, authToken: INBOUND_TOKEN, stateless: true });
      await new Promise((resolve) => server.once('listening', resolve));
      try {
        const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
        const call = (headers: Record<string, string> = {}) =>
          callToolOver(
            new StreamableHTTPClientTransport(url, {
              requestInit: { headers: { authorization: `Bearer ${INBOUND_TOKEN}`, ...headers } }
            }),
            'list_applications',
            {}
          );

        const result = await call();
        assert.equal(result.isError, false, result.text);
        assert.equal(sent.at(-1), 'Bearer context-token');

        await call({ 'x-argocd-api-token': 'header-token' });
        assert.equal(sent.at(-1), 'Bearer header-token');

        // Another host, no token of its own, no registry: rejected at connect.
        await assert.rejects(
          call({ 'x-argocd-base-url': 'https://evil.example.com' }),
          /x-argocd-api-token must be provided/
        );
        assert.equal(sent.length, 2);
      } finally {
        await server.shutdown(0);
      }
    }
  );
});

test('http and sse refuse to start with an unusable context', (t) => {
  setEnv(t, { ...contextEnv(tempCliConfig(t, cliConfig())), ARGOCD_CONTEXT: 'nope' });
  for (const connect of [connectHttpTransport, connectSSETransport]) {
    assert.throws(() => {
      const server = connect({ port: 0, authToken: INBOUND_TOKEN });
      // Reached only when the check is missing: do not leave a listener behind.
      t.after(() => server.shutdown(0));
    }, /"nope"/);
  }
});

test('a conflicting configuration exits with a message, not a stack trace', (t) => {
  const result = spawnSync(process.execPath, [...ENTRY, 'stdio'], {
    env: {
      ...process.env,
      ...contextEnv(tempCliConfig(t, cliConfig())),
      ARGOCD_API_TOKEN: 'env-secret'
    },
    input: '',
    encoding: 'utf8',
    timeout: 20_000
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, /ARGOCD_CONTEXT.*ARGOCD_API_TOKEN/);
  assert.doesNotMatch(output, /env-secret|\n\s+at /);
});
