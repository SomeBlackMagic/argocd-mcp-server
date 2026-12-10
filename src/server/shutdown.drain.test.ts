import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { connectHttpTransport, connectSSETransport } from './transport.js';
import { createDrainGate, trackSession } from './shutdown.js';

// Shutdown while a tool call is running: the call must be allowed to finish and its
// result delivered before its session is closed, within the grace period.

const INBOUND_TOKEN = 'inbound-secret';

const freePort = async (): Promise<number> => {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

// A stand-in ArgoCD whose application list answers after `delayMs`. `called`
// settles when the request arrives, i.e. once the tool call is in flight.
const fakeArgoCD = async (delayMs: number) => {
  let markCalled: () => void = () => {};
  const called = new Promise<void>((resolve) => (markCalled = resolve));
  let answeredAt = 0;
  const server = http.createServer((req, res) => {
    markCalled();
    const timer = setTimeout(() => {
      answeredAt = Date.now();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ items: [{ metadata: { name: 'demo' } }] }));
    }, delayMs);
    res.on('close', () => clearTimeout(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    called,
    answeredAt: () => answeredAt,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
};

const headers = (port: number, argocdUrl: string) => ({
  host: `localhost:${port}`,
  authorization: `Bearer ${INBOUND_TOKEN}`,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'x-argocd-base-url': argocdUrl,
  'x-argocd-api-token': 'fake-token'
});

type Exchange = {
  status: number;
  headers: http.IncomingHttpHeaders;
  // Everything the server wrote, once the response has ended or been cut off.
  body: Promise<string>;
  // Settles when the response ends or its socket goes away.
  ended: Promise<number>;
};

const exchange = (
  port: number,
  method: string,
  path: string,
  extraHeaders: Record<string, string>,
  body?: string
): Promise<Exchange> =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: extraHeaders },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        const ended = new Promise<number>((done) => {
          const finish = () => done(Date.now());
          res.on('end', finish);
          res.on('close', finish);
          res.on('error', finish);
        });
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: ended.then(() => text),
          ended
        });
      }
    );
    req.on('error', reject);
    req.end(body);
  });

const initialize = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'drain-test', version: '1.0.0' }
  }
});

const toolCall = JSON.stringify({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: 'list_applications', arguments: {} }
});

// Pull the JSON-RPC response with the given id out of an SSE body.
const responseFor = (sseBody: string, id: number) =>
  sseBody
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => {
      try {
        return JSON.parse(line.slice('data: '.length));
      } catch {
        return undefined;
      }
    })
    .find((message) => message?.id === id);

const startHttpSession = async (port: number, argocdUrl: string) => {
  const init = await exchange(port, 'POST', '/mcp', headers(port, argocdUrl), initialize);
  assert.equal(init.status, 200);
  await init.body;
  const sessionId = init.headers['mcp-session-id'];
  assert.equal(typeof sessionId, 'string');
  return { ...headers(port, argocdUrl), 'mcp-session-id': sessionId as string };
};

test('shutdown lets an in-flight tool call on an HTTP session finish and deliver its result', async () => {
  const argocd = await fakeArgoCD(400);
  const port = await freePort();
  const server = connectHttpTransport({ port, authToken: INBOUND_TOKEN });
  await once(server, 'listening');
  try {
    const busy = await startHttpSession(port, argocd.url);
    // A second session with only its notification stream open: nothing in flight.
    const idle = await startHttpSession(port, argocd.url);
    const idleStream = await exchange(port, 'GET', '/mcp', {
      ...idle,
      accept: 'text/event-stream'
    });
    assert.equal(idleStream.status, 200);

    const call = await exchange(port, 'POST', '/mcp', busy, toolCall);
    assert.equal(call.status, 200);
    await argocd.called;

    await server.shutdown();

    const result = responseFor(await call.body, 2);
    assert.ok(result, 'the tool call result was not delivered');
    assert.match(JSON.stringify(result.result), /demo/);
    // The idle session was closed at once, not after the busy one drained.
    assert.ok(
      (await idleStream.ended) < argocd.answeredAt(),
      'idle session waited for the busy one'
    );
    assert.equal(server.listening, false);
  } finally {
    await server.shutdown();
    await argocd.close();
  }
});

test('shutdown lets an in-flight tool call on an SSE session finish and deliver its result', async () => {
  const argocd = await fakeArgoCD(400);
  const port = await freePort();
  const server = connectSSETransport({ port, authToken: INBOUND_TOKEN });
  await once(server, 'listening');
  try {
    const sseHeaders = { ...headers(port, argocd.url), accept: 'text/event-stream' };
    const stream = await new Promise<{ endpoint: string; body: Promise<string> }>(
      (resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, method: 'GET', path: '/sse', headers: sseHeaders },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            const body = new Promise<string>((done) => {
              res.on('end', () => done(text));
              res.on('close', () => done(text));
            });
            res.on('data', (chunk) => {
              text += chunk;
              const match = /event: endpoint\ndata: (\S+)/.exec(text);
              if (match) resolve({ endpoint: match[1], body });
            });
          }
        );
        req.on('error', reject);
        req.end();
      }
    );

    const post = async (message: string) => {
      const res = await exchange(port, 'POST', stream.endpoint, headers(port, argocd.url), message);
      assert.equal(res.status, 202);
      await res.body;
    };
    await post(initialize);
    await post(toolCall);
    await argocd.called;

    await server.shutdown();

    const result = responseFor(await stream.body, 2);
    assert.ok(result, 'the tool call result was not delivered');
    assert.match(JSON.stringify(result.result), /demo/);
    assert.equal(server.listening, false);
  } finally {
    await server.shutdown();
    await argocd.close();
  }
});

test('a tool call that outlives the grace period is abandoned and shutdown still completes', async () => {
  const argocd = await fakeArgoCD(5_000);
  const port = await freePort();
  const server = connectHttpTransport({ port, authToken: INBOUND_TOKEN });
  await once(server, 'listening');
  try {
    const session = await startHttpSession(port, argocd.url);
    const call = await exchange(port, 'POST', '/mcp', session, toolCall);
    await argocd.called;

    const started = Date.now();
    await server.shutdown(200);
    const took = Date.now() - started;
    assert.ok(took >= 150, `shutdown did not wait for the grace period (${took} ms)`);
    assert.ok(took < 2_000, `shutdown waited past the grace period (${took} ms)`);
    assert.equal(responseFor(await call.body, 2), undefined);
    assert.equal(server.listening, false);
  } finally {
    await server.shutdown();
    await argocd.close();
  }
});

test('a stateless tool call in flight is allowed to finish', async () => {
  const argocd = await fakeArgoCD(400);
  const port = await freePort();
  const server = connectHttpTransport({ port, authToken: INBOUND_TOKEN, stateless: true });
  await once(server, 'listening');
  try {
    const call = await exchange(port, 'POST', '/mcp', headers(port, argocd.url), toolCall);
    await argocd.called;
    await server.shutdown();
    const result = responseFor(await call.body, 2);
    assert.ok(result, 'the tool call result was not delivered');
    assert.match(JSON.stringify(result.result), /demo/);
  } finally {
    await server.shutdown();
    await argocd.close();
  }
});

test('the drain gate turns requests away with 503 once shutdown begins', async () => {
  const gate = createDrainGate();
  const app = express();
  app.use(gate.middleware);
  app.post('/mcp', (_req, res) => {
    res.status(200).send('ok');
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const before = await exchange(port, 'POST', '/mcp', {});
    assert.equal(before.status, 200);

    gate.close();
    const after = await exchange(port, 'POST', '/mcp', {});
    assert.equal(after.status, 503);
    assert.equal(after.headers.connection, 'close');
    assert.match(await after.body, /shutting down/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// A bare transport: enough to drive trackSession without a network.
const fakeTransport = () => {
  const sent: JSONRPCMessage[] = [];
  const transport: Transport = {
    start: async () => {},
    send: async (message) => {
      sent.push(message);
    },
    close: async () => {
      transport.onclose?.();
    }
  };
  transport.onmessage = () => {};
  return { transport, sent };
};

const settledWithin = async (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);

test('trackSession counts a request until its response is sent', async () => {
  const { transport } = fakeTransport();
  const session = trackSession(transport);
  assert.equal(session.activeCount(), 0);
  assert.equal(await settledWithin(session.drained(), 10), true);

  transport.onmessage?.({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} });
  assert.equal(session.activeCount(), 1);
  const drained = session.drained();
  assert.equal(await settledWithin(drained, 20), false);

  // A notification and a response to some other id do not end it.
  await transport.send({ jsonrpc: '2.0', method: 'notifications/progress', params: {} });
  await transport.send({ jsonrpc: '2.0', id: 8, result: {} });
  assert.equal(session.activeCount(), 1);

  await transport.send({ jsonrpc: '2.0', id: 7, result: {} });
  assert.equal(session.activeCount(), 0);
  assert.equal(await settledWithin(drained, 10), true);
});

test('trackSession ends a request on an error response, a cancellation, or close', async () => {
  const { transport } = fakeTransport();
  const session = trackSession(transport);

  transport.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} });
  await transport.send({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } });
  assert.equal(session.activeCount(), 0);

  transport.onmessage?.({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} });
  transport.onmessage?.({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 2 }
  });
  assert.equal(session.activeCount(), 0);

  transport.onmessage?.({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} });
  const drained = session.drained();
  await session.close();
  assert.equal(await settledWithin(drained, 10), true);
  assert.equal(session.activeCount(), 0);
});
