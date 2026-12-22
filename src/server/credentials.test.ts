import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { rmSync, writeFileSync } from 'node:fs';
import { resolveDefaultCredentials, sessionCredentials } from './credentials.js';
import { cliConfig, tempCliConfig } from './testHelpers.js';

const jwt = (claims: Record<string, unknown>): string =>
  ['{"alg":"HS256"}', JSON.stringify(claims), 'signature']
    .map((part) => Buffer.from(part).toString('base64url'))
    .join('.');

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Context mode with a config file the test can rewrite.
const contextMode = (t: TestContext, token = 'context-token') => {
  const path = tempCliConfig(t, cliConfig({ token }));
  const defaults = resolveDefaultCredentials({ ARGOCD_CONTEXT: 'prod', ARGOCD_CONFIG_PATH: path });
  const readToken = defaults.argocdApiToken;
  assert.equal(typeof readToken, 'function', 'the context token is read on demand');
  return { path, defaults, readToken: readToken as () => string };
};

// --- Choosing the source ---------------------------------------------------

test('without ARGOCD_CONTEXT the env variables are used as before', () => {
  assert.deepEqual(
    resolveDefaultCredentials({ ARGOCD_BASE_URL: 'https://a.example.com', ARGOCD_API_TOKEN: 't' }),
    { source: 'env', argocdBaseUrl: 'https://a.example.com', argocdApiToken: 't' }
  );
});

test('with nothing configured the defaults are empty', () => {
  assert.deepEqual(resolveDefaultCredentials({ ARGOCD_CONTEXT: ' ' }), {
    source: 'env',
    argocdBaseUrl: '',
    argocdApiToken: ''
  });
});

test('ARGOCD_CONTEXT takes both the base URL and the token from the context', (t) => {
  const { defaults, readToken } = contextMode(t);
  assert.equal(defaults.source, 'context');
  assert.equal(defaults.argocdBaseUrl, 'https://argocd.example.com');
  assert.equal(readToken(), 'context-token');
});

test('ARGOCD_CONTEXT together with a token or base URL variable is refused', (t) => {
  const path = tempCliConfig(t, cliConfig());
  const context = { ARGOCD_CONTEXT: 'prod', ARGOCD_CONFIG_PATH: path };
  for (const [name, value] of [
    ['ARGOCD_API_TOKEN', 'env-secret'],
    ['ARGOCD_BASE_URL', 'https://a.example.com']
  ]) {
    assert.throws(
      () => resolveDefaultCredentials({ ...context, [name]: value }),
      (error: Error) => {
        assert.match(error.message, /ARGOCD_CONTEXT/);
        assert.match(error.message, new RegExp(name));
        assert.doesNotMatch(error.message, /env-secret/);
        return true;
      }
    );
  }
});

test('empty token and base URL variables do not conflict with ARGOCD_CONTEXT', (t) => {
  // MCP client configs often keep the keys with an empty value.
  const defaults = resolveDefaultCredentials({
    ARGOCD_CONTEXT: 'prod',
    ARGOCD_CONFIG_PATH: tempCliConfig(t, cliConfig()),
    ARGOCD_API_TOKEN: '',
    ARGOCD_BASE_URL: ''
  });
  assert.equal(defaults.source, 'context');
});

test('ARGOCD_CONFIG_PATH without ARGOCD_CONTEXT is refused', () => {
  assert.throws(
    () => resolveDefaultCredentials({ ARGOCD_CONFIG_PATH: '/some/config' }),
    /ARGOCD_CONFIG_PATH.*ARGOCD_CONTEXT/
  );
});

test('an unknown context fails at startup', (t) => {
  const path = tempCliConfig(t, cliConfig());
  assert.throws(
    () => resolveDefaultCredentials({ ARGOCD_CONTEXT: 'nope', ARGOCD_CONFIG_PATH: path }),
    /"nope"/
  );
});

// --- Reading the token -----------------------------------------------------

test('a token renewed by the CLI is picked up without a restart', (t) => {
  const { path, readToken } = contextMode(t, 'first');
  assert.equal(readToken(), 'first');
  writeFileSync(path, cliConfig({ token: 'second' }));
  assert.equal(readToken(), 'second');
});

test('an expired token does not stop startup, but reading it asks for a relogin', (t) => {
  const token = jwt({ exp: nowSeconds() - 60 });
  const { path, readToken } = contextMode(t, token);
  assert.throws(readToken, (error: Error) => {
    assert.match(error.message, /"prod".*expired.*argocd relogin/s);
    assert.ok(!error.message.includes(token));
    return true;
  });
  // The very next call works once the user has logged in again.
  const renewed = jwt({ exp: nowSeconds() + 3600 });
  writeFileSync(path, cliConfig({ token: renewed }));
  assert.equal(readToken(), renewed);
});

test('a JWT without an expiry is accepted', (t) => {
  const token = jwt({ sub: 'robot:apiKey' });
  assert.equal(contextMode(t, token).readToken(), token);
});

test('the token is withheld when the context now points to another server', (t) => {
  // The session keeps the base URL it started with; a token issued by another
  // server must not be sent there.
  const { path, readToken } = contextMode(t);
  writeFileSync(path, cliConfig({ server: 'other.example.com', token: 'other-token' }));
  assert.throws(readToken, /server.*changed.*[Rr]estart/s);
});

test('a config that disappears fails the read and recovers when it is back', (t) => {
  const { path, readToken } = contextMode(t);
  rmSync(path);
  assert.throws(readToken, new RegExp(path));
  writeFileSync(path, cliConfig({ token: 'back' }), { mode: 0o600 });
  assert.equal(readToken(), 'back');
});

// --- Client headers --------------------------------------------------------

test('without headers a session uses the defaults', (t) => {
  const { defaults, readToken } = contextMode(t);
  assert.deepEqual(sessionCredentials(defaults, {}), {
    argocdBaseUrl: 'https://argocd.example.com',
    argocdApiToken: readToken
  });
});

test('headers win over the context', (t) => {
  const headers = { baseUrl: 'https://b.example.com', apiToken: 'header-token' };
  assert.deepEqual(sessionCredentials(contextMode(t).defaults, headers), {
    argocdBaseUrl: 'https://b.example.com',
    argocdApiToken: 'header-token'
  });
});

test('a base URL header for another host does not receive the context token', (t) => {
  const session = sessionCredentials(contextMode(t).defaults, {
    baseUrl: 'https://evil.example.com'
  });
  assert.deepEqual(session, { argocdBaseUrl: 'https://evil.example.com', argocdApiToken: '' });
});

test('a base URL header that names the context server keeps the context token', (t) => {
  const { defaults, readToken } = contextMode(t);
  const session = sessionCredentials(defaults, { baseUrl: 'https://ArgoCD.example.com/' });
  assert.equal(session.argocdApiToken, readToken);
});

test('header handling in env mode is unchanged', () => {
  const defaults = resolveDefaultCredentials({
    ARGOCD_BASE_URL: 'https://a.example.com',
    ARGOCD_API_TOKEN: 'env-token'
  });
  assert.deepEqual(sessionCredentials(defaults, { baseUrl: 'https://b.example.com' }), {
    argocdBaseUrl: 'https://b.example.com',
    argocdApiToken: 'env-token'
  });
  assert.deepEqual(sessionCredentials(defaults, { apiToken: 'header-token' }), {
    argocdBaseUrl: 'https://a.example.com',
    argocdApiToken: 'header-token'
  });
});
