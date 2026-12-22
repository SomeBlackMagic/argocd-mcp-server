import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliConfigPath, loadCliContext } from './cliConfig.js';

const SECRET = 'cli-secret-token';

const tempDir = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-config-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeConfig = (t: TestContext, contents: string, mode = 0o600): string => {
  const path = join(tempDir(t), 'config');
  writeFileSync(path, contents, { mode });
  return path;
};

// A config with one context, "prod", whose server entry has the given extra lines.
const configWith = (serverLines: string[] = [], server = 'argocd.example.com') => {
  // The CLI always writes this key, empty when unused.
  const rootPath = serverLines.some((line) => line.startsWith('grpc-web-root-path'))
    ? []
    : ['grpc-web-root-path: ""'];
  return [
    'contexts:',
    '- name: prod',
    `  server: ${server}`,
    '  user: prod',
    'current-context: prod',
    'prompts-enabled: false',
    'servers:',
    `- server: ${server}`,
    ...[...rootPath, ...serverLines].map((line) => `  ${line}`),
    'users:',
    `- auth-token: ${SECRET}`,
    '  name: prod',
    ''
  ].join('\n');
};

const MULTI_CONTEXT = `
contexts:
- name: staging
  server: staging.example.com
  user: staging
- name: prod
  server: argocd.example.com:8443
  user: robot
current-context: staging
servers:
- grpc-web-root-path: ""
  server: staging.example.com
- grpc-web: true
  grpc-web-root-path: ""
  server: argocd.example.com:8443
users:
- auth-token: staging-token
  name: staging
- auth-token: ${SECRET}
  name: robot
  refresh-token: refresh-secret
`;

// Assert that loading fails with `expected`, and that the message leaks no secret.
const assertRejected = (path: string, name: string, expected: RegExp) =>
  assert.throws(
    () => loadCliContext(path, name),
    (error: Error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, new RegExp(`${SECRET}|refresh-secret`));
      return true;
    }
  );

// --- Config file lookup ----------------------------------------------------

test('the config path falls back to ~/.config/argocd/config', (t) => {
  const home = tempDir(t);
  assert.equal(cliConfigPath({}, home), join(home, '.config', 'argocd', 'config'));
});

test('XDG_CONFIG_HOME is used over ~/.config', (t) => {
  assert.equal(
    cliConfigPath({ XDG_CONFIG_HOME: '/xdg' }, tempDir(t)),
    join('/xdg', 'argocd', 'config')
  );
});

test('an existing ~/.argocd directory is used over XDG_CONFIG_HOME', (t) => {
  const home = tempDir(t);
  mkdirSync(join(home, '.argocd'));
  assert.equal(cliConfigPath({ XDG_CONFIG_HOME: '/xdg' }, home), join(home, '.argocd', 'config'));
});

test('ARGOCD_CONFIG_DIR is used over ~/.argocd', (t) => {
  const home = tempDir(t);
  mkdirSync(join(home, '.argocd'));
  assert.equal(cliConfigPath({ ARGOCD_CONFIG_DIR: '/custom' }, home), join('/custom', 'config'));
});

test('ARGOCD_CONFIG_PATH names the file itself and wins over everything', (t) => {
  assert.equal(
    cliConfigPath({ ARGOCD_CONFIG_PATH: '/file.yaml', ARGOCD_CONFIG_DIR: '/custom' }, tempDir(t)),
    '/file.yaml'
  );
});

// --- Context resolution ----------------------------------------------------

test('the named context is resolved, not the current one', (t) => {
  // The user name differs from the context name, so it must be followed as a reference.
  const context = loadCliContext(writeConfig(t, MULTI_CONTEXT), 'prod');
  assert.equal(context.name, 'prod');
  assert.equal(context.baseUrl, 'https://argocd.example.com:8443');
  assert.equal(context.token, SECRET);
  assert.deepEqual(context.warnings, []);
});

test('plain-text selects http', (t) => {
  const path = writeConfig(t, configWith(['plain-text: true'], 'localhost:8080'));
  assert.equal(loadCliContext(path, 'prod').baseUrl, 'http://localhost:8080');
});

test('insecure is reported as a warning that points to NODE_EXTRA_CA_CERTS', (t) => {
  const { baseUrl, warnings } = loadCliContext(
    writeConfig(t, configWith(['insecure: true'])),
    'prod'
  );
  assert.equal(baseUrl, 'https://argocd.example.com');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /insecure.*NODE_EXTRA_CA_CERTS/);
});

test('certificate-authority-data is reported as a warning', (t) => {
  const path = writeConfig(t, configWith(['certificate-authority-data: Zm9v']));
  const { warnings } = loadCliContext(path, 'prod');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /certificate-authority-data.*NODE_EXTRA_CA_CERTS/);
});

test(
  'a config file readable by other users is reported as a warning',
  { skip: process.platform === 'win32' },
  (t) => {
    const { warnings } = loadCliContext(writeConfig(t, configWith(), 0o644), 'prod');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /readable by/);
  }
);

// --- Unusable configuration ------------------------------------------------

test('a missing file is an error that names the path', (t) => {
  const path = join(tempDir(t), 'absent');
  assertRejected(path, 'prod', new RegExp(`Failed to read.*${path}`));
});

test('invalid YAML is an error that does not quote the file', (t) => {
  // YAML parsers like to echo the offending line, which here holds the token.
  const path = writeConfig(t, `users:\n- auth-token: "${SECRET}\n  name: [`);
  assertRejected(path, 'prod', /not valid YAML/);
});

test('a file that is not an argocd config is an error', (t) => {
  assertRejected(writeConfig(t, '- just\n- a list\n'), 'prod', /not an argocd CLI config/);
});

test('an unknown context is an error that lists the available names', (t) => {
  assertRejected(writeConfig(t, MULTI_CONTEXT), 'nope', /"nope".*staging.*prod/s);
});

test('a config with no contexts left reports the unknown context', (t) => {
  const path = writeConfig(t, 'contexts: null\nservers: null\nusers: null\n');
  assertRejected(path, 'prod', /"prod"/);
});

test('a context that refers to a missing server or user is an error', (t) => {
  const context = 'contexts:\n- name: prod\n  server: a.example.com\n  user: prod\n';
  assertRejected(
    writeConfig(t, `${context}servers: []\nusers:\n- name: prod\n  auth-token: ${SECRET}\n`),
    'prod',
    /server "a\.example\.com"/i
  );
  assertRejected(
    writeConfig(t, `${context}servers:\n- server: a.example.com\nusers: []\n`),
    'prod',
    /user "prod"/i
  );
});

test('a context without a token asks the user to log in', (t) => {
  // What `argocd logout` leaves behind.
  const path = writeConfig(t, configWith().replace(`- auth-token: ${SECRET}\n  name`, '- name'));
  assertRejected(path, 'prod', /no token.*argocd login/s);
});

for (const [name, lines, server, expected] of [
  ['core mode', ['core: true'], 'kubernetes', /core/],
  ['port-forward', [], 'port-forward', /port-forward/],
  ['a root path', ['grpc-web-root-path: /argo'], 'a.example.com', /grpc-web-root-path/],
  ['a client certificate file', ['client-certificate: /c.pem'], 'a.example.com', /client-certif/],
  [
    'inline client certificate',
    ['client-certificate-data: Zg=='],
    'a.example.com',
    /client-certif/
  ],
  // Prefixing "https://" blindly would send the token to a host named "https".
  ['a server with a scheme', [], 'https://a.example.com', /server address/],
  ['a server with user info', [], 'a.example.com@evil.example', /server address/]
] as [string, string[], string, RegExp][]) {
  test(`a context with ${name} is refused`, (t) => {
    assertRejected(writeConfig(t, configWith(lines, server)), 'prod', expected);
  });
}

test('a root path of "/" is the same as none', (t) => {
  const path = writeConfig(t, configWith(['grpc-web-root-path: /']));
  assert.equal(loadCliContext(path, 'prod').baseUrl, 'https://argocd.example.com');
});
