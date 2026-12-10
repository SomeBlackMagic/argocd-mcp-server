import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { formatPayload, instrumentTransport, redact, REDACTED } from './mcpLogging.js';

const capture = () => {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()));
      cb();
    }
  });
  return { log: pino({ level: 'debug' }, stream), lines };
};

const fakeTransport = () => {
  const sent: JSONRPCMessage[] = [];
  const received: JSONRPCMessage[] = [];
  const transport: Transport = {
    sessionId: 'sess-1',
    start: async () => {},
    close: async () => {},
    send: async (m) => {
      sent.push(m);
    },
    onmessage: (m) => {
      received.push(m);
    }
  };
  return { transport, sent, received };
};

const flush = () => new Promise((r) => setImmediate(r));

test('redact hides secret-looking keys at any depth', () => {
  assert.deepEqual(redact({ a: 1, apiToken: 't', nested: [{ password: 'p', name: 'n' }] }), {
    a: 1,
    apiToken: REDACTED,
    nested: [{ password: REDACTED, name: 'n' }]
  });
});

test('formatPayload truncates past MCP_LOG_MAX_PAYLOAD_LENGTH', () => {
  process.env.MCP_LOG_MAX_PAYLOAD_LENGTH = '10';
  try {
    assert.deepEqual(formatPayload('short'), 'short');
    const long = formatPayload('x'.repeat(50)) as {
      truncated: boolean;
      length: number;
      preview: string;
    };
    assert.equal(long.truncated, true);
    assert.equal(long.length, 52);
    assert.equal(long.preview.length, 10);
    process.env.MCP_LOG_MAX_PAYLOAD_LENGTH = '0';
    assert.equal(formatPayload('x'.repeat(50)), 'x'.repeat(50));
  } finally {
    delete process.env.MCP_LOG_MAX_PAYLOAD_LENGTH;
  }
});

test('logs a tool call with its arguments and the text returned to the model', async () => {
  const { log, lines } = capture();
  const { transport, sent, received } = fakeTransport();
  instrumentTransport(transport, { transport: 'http' }, log);

  transport.onmessage!({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'get_application', arguments: { applicationName: 'app', token: 's' } }
  });
  await transport.send({
    jsonrpc: '2.0',
    id: 7,
    result: { isError: true, content: [{ type: 'text', text: 'not found' }] }
  });
  await flush();

  assert.equal(received.length, 1, 'message still reaches the server');
  assert.equal(sent.length, 1, 'response still reaches the client');
  const [request, response] = lines;
  assert.equal(request.tool, 'get_application');
  assert.equal(request.sessionId, 'sess-1');
  assert.deepEqual(request.arguments, { applicationName: 'app', token: REDACTED });
  assert.equal(response.level, 40);
  assert.equal(response.isError, true);
  assert.equal(response.response, 'not found');
  assert.equal(typeof response.durationMs, 'number');
});

test('logs JSON-RPC errors and honours MCP_LOG_PAYLOADS=false', async () => {
  process.env.MCP_LOG_PAYLOADS = 'false';
  try {
    const { log, lines } = capture();
    const { transport } = fakeTransport();
    instrumentTransport(transport, { transport: 'http' }, log);
    transport.onmessage!({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { cursor: 'c' } });
    await transport.send({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'nope' } });
    await flush();
    assert.equal(lines[0].params, undefined);
    assert.equal(lines[1].level, 40);
    assert.equal(lines[1].method, 'tools/list');
    assert.deepEqual(lines[1].error, { code: -32601, message: 'nope' });
  } finally {
    delete process.env.MCP_LOG_PAYLOADS;
  }
});

test('a cancelled request is logged and no longer tracked as unanswered', async () => {
  const { log, lines } = capture();
  const { transport } = fakeTransport();
  instrumentTransport(transport, { transport: 'stdio' }, log);
  transport.onmessage!({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'sync_application', arguments: {} }
  });
  transport.onmessage!({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 5, reason: 'user aborted' }
  });
  transport.onclose!();
  await flush();
  const cancelled = lines.find((l) => l.rpc === 'cancelled');
  assert.equal(cancelled?.tool, 'sync_application');
  assert.equal(cancelled?.reason, 'user aborted');
  assert.equal(
    lines.some((l) => String(l.msg).includes('unanswered')),
    false
  );
});
