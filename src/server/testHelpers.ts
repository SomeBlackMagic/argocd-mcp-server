import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from './server.js';
import { TokenRegistry } from './tokenRegistry.js';

export type CapturedRequest = { method?: string; url?: string; body: unknown };

// Call a tool through a real MCP client, so arguments pass the tool's input
// schema, against a stand-in ArgoCD API answered by `respond`.
export const callToolWithStub = async (
  name: string,
  args: Record<string, unknown>,
  respond: (req: CapturedRequest, res: ServerResponse) => void
) => {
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

  const server = createServer({
    argocdBaseUrl: `http://127.0.0.1:${(argocd.address() as AddressInfo).port}`,
    argocdApiToken: 'secret-token',
    tokenRegistry: new TokenRegistry()
  });
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[]).map((c) => c.text).join('\n');
    return { isError: result.isError, text, requests };
  } finally {
    await client.close();
    argocd.closeAllConnections();
    await new Promise((resolve) => argocd.close(resolve));
  }
};
