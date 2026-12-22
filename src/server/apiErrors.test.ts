import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { test } from 'node:test';
import { callToolWithStub } from './testHelpers.js';

// ArgoCD's grpc-gateway reports failures as {"error","code","message"} with a
// non-2xx status, and failures inside a log stream as an {"error":{...}} line.

const fail = (res: ServerResponse, status: number, message: string) => {
  res.statusCode = status;
  res.end(JSON.stringify({ error: message, code: 7, message }));
};

const ref = (name: string) => ({
  uid: `uid-${name}`,
  kind: 'Pod',
  namespace: 'prod',
  name,
  version: 'v1',
  group: ''
});

const app = { applicationName: 'guestbook', applicationNamespace: 'team-a' };

test('a rejected sync is an error with the status, request and ArgoCD message', async () => {
  const { isError, text } = await callToolWithStub(
    'sync_application',
    { applicationName: 'guestbook' },
    (_req, res) => fail(res, 403, 'cannot sync: blocked by sync window')
  );
  assert.equal(isError, true);
  assert.equal(
    text,
    'ArgoCD API error: 403 Forbidden on POST /api/v1/applications/guestbook/sync: cannot sync: blocked by sync window'
  );
});

test('a denied list is an error, not an empty list', async () => {
  const { isError, text } = await callToolWithStub('list_applications', {}, (_req, res) =>
    fail(res, 401, 'invalid session')
  );
  assert.equal(isError, true);
  assert.match(text, /401 Unauthorized.*invalid session/);
});

test('a failed DELETE is an error', async () => {
  const { isError, text } = await callToolWithStub(
    'delete_application',
    { applicationName: 'guestbook' },
    (_req, res) => fail(res, 404, 'not found')
  );
  assert.equal(isError, true);
  assert.match(text, /404 Not Found on DELETE .*: not found/);
});

test('a non-JSON error page keeps the status and is shortened', async () => {
  const { isError, text } = await callToolWithStub('list_clusters', {}, (_req, res) => {
    res.statusCode = 502;
    res.end('<html>upstream down</html>' + 'x'.repeat(10_000));
  });
  assert.equal(isError, true);
  assert.match(text, /502 Bad Gateway.*upstream down/);
  assert.ok(text.length < 1000);
});

test('an error without a body still reports the status', async () => {
  const { isError, text } = await callToolWithStub('list_clusters', {}, (_req, res) => {
    res.statusCode = 503;
    res.end();
  });
  assert.equal(isError, true);
  assert.equal(text, 'ArgoCD API error: 503 Service Unavailable on GET /api/v1/clusters');
});

test('a successful response that is not JSON is explained', async () => {
  const { isError, text } = await callToolWithStub('list_clusters', {}, (_req, res) =>
    res.end('<html>login</html>')
  );
  assert.equal(isError, true);
  assert.match(text, /200 OK on GET \/api\/v1\/clusters: response is not JSON: <html>login/);
});

const logs = (respond: (res: ServerResponse) => void) =>
  callToolWithStub(
    'get_application_workload_logs',
    { ...app, resourceRef: ref('web'), container: 'main' },
    (_req, res) => respond(res)
  );

test('log stream: a non-2xx status is an error', async () => {
  const { isError, text } = await logs((res) => {
    res.statusCode = 403;
    res.end('{"error":{"grpc_code":7,"http_code":403,"message":"permission denied"}}');
  });
  assert.equal(isError, true);
  assert.match(text, /403 Forbidden on GET .*\/logs: permission denied/);
});

test('log stream: an error line inside a 200 stream is an error', async () => {
  const { isError, text } = await logs((res) =>
    res.end(
      '{"result":{"content":"one"}}\n{"error":{"grpc_code":3,"http_code":400,"message":"container not found"}}\n'
    )
  );
  assert.equal(isError, true);
  assert.match(text, /container not found/);
});

test('log stream: entries are returned, including a last line without a newline', async () => {
  const { isError, text } = await logs((res) =>
    res.end('{"result":{"content":"one"}}\n{"result":{"content":"two"}}')
  );
  assert.ok(!isError, text);
  assert.deepEqual(JSON.parse(text), [{ content: 'one' }, { content: 'two' }]);
});

test('get_resources reports a failed resource in place and keeps the others', async () => {
  const { isError, text } = await callToolWithStub(
    'get_resources',
    { ...app, resourceRefs: [ref('good'), ref('gone')] },
    (req, res) =>
      req.url?.includes('resourceName=gone')
        ? fail(res, 404, 'pod not found')
        : res.end('{"manifest":"{}"}')
  );
  assert.ok(!isError, text);
  const [good, gone] = JSON.parse(text);
  assert.equal(good, '{}');
  assert.deepEqual(gone.resourceRef, ref('gone'));
  assert.match(gone.error, /404 Not Found.*pod not found/);
});

test('get_resources is an error when every resource fails', async () => {
  const { isError, text } = await callToolWithStub(
    'get_resources',
    { ...app, resourceRefs: [ref('a'), ref('b')] },
    (_req, res) => fail(res, 403, 'permission denied')
  );
  assert.equal(isError, true);
  assert.match(text, /403 Forbidden.*permission denied/);
});

test('get_resources looks up the resource tree in the application namespace', async () => {
  const { isError, text, requests } = await callToolWithStub('get_resources', app, (_req, res) =>
    res.end('{"nodes":[]}')
  );
  assert.ok(!isError, text);
  assert.equal(text, '[]');
  assert.equal(requests[0].url, '/api/v1/applications/guestbook/resource-tree?appNamespace=team-a');
});
