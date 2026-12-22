import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ElicitRequestSchema,
  type ElicitRequestFormParams,
  type ElicitResult
} from '@modelcontextprotocol/sdk/types.js';
import { createServer } from './server.js';
import { TokenRegistry } from './tokenRegistry.js';

export type CapturedRequest = { method?: string; url?: string; body: unknown };
export type Elicit = (params: ElicitRequestFormParams) => ElicitResult | Promise<ElicitResult>;

// Run `use` against a stand-in ArgoCD API answered by `respond`.
export const withArgoCDStub = async <T>(
  respond: (req: CapturedRequest, res: ServerResponse) => void,
  use: (baseUrl: string, requests: CapturedRequest[]) => Promise<T>
): Promise<T> => {
  const requests: CapturedRequest[] = [];
  const argocd = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const captured = {
        method: req.method,
        url: req.url,
        body: raw ? JSON.parse(raw) : undefined
      };
      requests.push(captured);
      respond(captured, res);
    });
  });
  await new Promise<void>((resolve) => argocd.listen(0, '127.0.0.1', resolve));
  try {
    return await use(`http://127.0.0.1:${(argocd.address() as AddressInfo).port}`, requests);
  } finally {
    argocd.closeAllConnections();
    await new Promise((resolve) => argocd.close(resolve));
  }
};

// Call a tool with a real MCP client. With `elicit`, the client declares
// support for elicitation and answers with it.
export const callToolOver = async (
  transport: Transport,
  name: string,
  args: Record<string, unknown>,
  elicit?: Elicit,
  signal?: AbortSignal
) => {
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    { capabilities: elicit ? { elicitation: {} } : {} }
  );
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, (request) =>
      elicit(request.params as ElicitRequestFormParams)
    );
  }
  try {
    await client.connect(transport);
    const result = await client.callTool({ name, arguments: args }, undefined, { signal });
    const text = (result.content as { text: string }[]).map((c) => c.text).join('\n');
    return { isError: result.isError, text };
  } finally {
    await client.close();
  }
};

export const callToolWithStub = (
  name: string,
  args: Record<string, unknown>,
  respond: (req: CapturedRequest, res: ServerResponse) => void,
  elicit?: Elicit
) =>
  withArgoCDStub(respond, async (argocdBaseUrl, requests) => {
    const server = createServer({
      argocdBaseUrl,
      argocdApiToken: 'secret-token',
      tokenRegistry: new TokenRegistry()
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const result = await callToolOver(clientTransport, name, args, elicit);
    return { ...result, requests, argocdBaseUrl };
  });

// An argocd CLI config holding a single context, "prod".
export const cliConfig = ({
  server = 'argocd.example.com',
  token = 'context-token',
  plainText = false
} = {}): string => `contexts:
- name: prod
  server: ${server}
  user: prod
current-context: prod
prompts-enabled: false
servers:
- grpc-web-root-path: ""
  plain-text: ${plainText}
  server: ${server}
users:
- auth-token: ${token}
  name: prod
`;

// Write an argocd CLI config that is removed when the test ends.
export const tempCliConfig = (t: TestContext, contents: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-config-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config');
  writeFileSync(path, contents, { mode: 0o600 });
  return path;
};
