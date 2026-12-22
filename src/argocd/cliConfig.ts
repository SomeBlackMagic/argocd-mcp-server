import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';

// Reads credentials from the config file written by the argocd CLI
// (`argocd login`). The CLI calls a named server + user pair a "context".
//
// The file holds tokens, so no error or warning here may quote its contents
// beyond context, server and user names.

export type CliContext = {
  name: string;
  baseUrl: string;
  token: string;
  // Settings of the context this server does not honour. Safe to log.
  warnings: string[];
};

const text = z.string().nullish();
const flag = z.boolean().nullish();
// The CLI writes an empty list as null.
const list = <T extends z.ZodTypeAny>(item: T) =>
  z
    .array(item)
    .nullish()
    .transform((items) => items ?? []);

const cliConfigSchema = z.object({
  contexts: list(z.object({ name: z.string(), server: z.string(), user: z.string() })),
  servers: list(
    z.object({
      server: z.string(),
      insecure: flag,
      'plain-text': flag,
      core: flag,
      'grpc-web-root-path': text,
      'certificate-authority-data': text,
      'client-certificate': text,
      'client-certificate-key': text,
      'client-certificate-data': text,
      'client-certificate-key-data': text
    })
  ),
  users: list(z.object({ name: z.string(), 'auth-token': text }))
});

type CliConfig = z.infer<typeof cliConfigSchema>;
type CliServer = CliConfig['servers'][number];

// Locate the config file the way the argocd CLI does.
export const cliConfigPath = (env: NodeJS.ProcessEnv, homeDir: string): string => {
  const explicit = env.ARGOCD_CONFIG_PATH?.trim();
  if (explicit) return explicit;
  if (env.ARGOCD_CONFIG_DIR) return join(env.ARGOCD_CONFIG_DIR, 'config');
  const legacyDir = join(homeDir, '.argocd');
  if (existsSync(legacyDir)) return join(legacyDir, 'config');
  return join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'argocd', 'config');
};

const parseCliConfig = (raw: string, configPath: string): CliConfig => {
  // The parser's own messages quote the offending line, which may hold a token.
  const document = parseDocument(raw);
  const [error] = document.errors;
  if (error) {
    const line = error.linePos ? ` at line ${error.linePos[0].line}` : '';
    throw new Error(`argocd CLI config "${configPath}" is not valid YAML (${error.code}${line})`);
  }
  let contents: unknown;
  try {
    contents = document.toJS();
  } catch {
    throw new Error(`argocd CLI config "${configPath}" is not valid YAML`);
  }
  const parsed = cliConfigSchema.safeParse(contents);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.')).filter(Boolean);
    throw new Error(
      `"${configPath}" is not an argocd CLI config` +
        (fields.length ? ` (unexpected value in ${fields.join(', ')})` : '')
    );
  }
  return parsed.data;
};

// Why this server cannot use the entry, or undefined when it can.
const unsupportedReason = (server: CliServer): string | undefined => {
  if (server.core) return 'it uses core mode, which has no ArgoCD API server';
  if (server.server === 'port-forward') return 'it was created with --port-forward';
  if (server['grpc-web-root-path']?.replace(/\//g, '')) {
    return 'grpc-web-root-path (ArgoCD under a sub-path) is not supported';
  }
  if (
    server['client-certificate'] ||
    server['client-certificate-key'] ||
    server['client-certificate-data'] ||
    server['client-certificate-key-data']
  ) {
    return 'client-certificate authentication is not supported';
  }
  return undefined;
};

// The CLI stores a bare host[:port]. Anything else could make the URL point to a
// different host than it appears to, and the token would be sent there.
const serverBaseUrl = (server: CliServer): string | undefined => {
  if (!/^[^\s/\\@?#]+$/.test(server.server)) return undefined;
  try {
    return new URL(`${server['plain-text'] ? 'http' : 'https'}://${server.server}`).origin;
  } catch {
    return undefined;
  }
};

const serverWarnings = (server: CliServer): string[] => {
  if (server['plain-text']) return [];
  const warnings: string[] = [];
  if (server.insecure) {
    warnings.push(
      'insecure is ignored and the TLS certificate is still verified. ' +
        'For a self-signed certificate, set NODE_EXTRA_CA_CERTS to its CA file.'
    );
  }
  if (server['certificate-authority-data']) {
    warnings.push(
      'certificate-authority-data is ignored. Set NODE_EXTRA_CA_CERTS to the CA file instead.'
    );
  }
  return warnings;
};

const readConfigFile = (configPath: string): { raw: string; warnings: string[] } => {
  try {
    const raw = readFileSync(configPath, 'utf8');
    // Windows has no permission bits to check.
    const exposed = process.platform !== 'win32' && (statSync(configPath).mode & 0o044) !== 0;
    return {
      raw,
      warnings: exposed
        ? [`"${configPath}" holds tokens and is readable by other users; use chmod 600.`]
        : []
    };
  } catch (error) {
    throw new Error(
      `Failed to read argocd CLI config "${configPath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
};

// Read the file and resolve one context. Throws when it cannot be used.
export const loadCliContext = (configPath: string, contextName: string): CliContext => {
  const { raw, warnings } = readConfigFile(configPath);
  const config = parseCliConfig(raw, configPath);

  const context = config.contexts.find(({ name }) => name === contextName);
  if (!context) {
    const available = config.contexts.map(({ name }) => `"${name}"`).join(', ') || 'none';
    throw new Error(
      `argocd context "${contextName}" not found in "${configPath}". Available: ${available}`
    );
  }
  const fail = (reason: string) =>
    new Error(`argocd context "${contextName}" in "${configPath}" cannot be used: ${reason}`);

  const server = config.servers.find((entry) => entry.server === context.server);
  if (!server) throw fail(`server "${context.server}" is not defined`);
  const unsupported = unsupportedReason(server);
  if (unsupported) throw fail(unsupported);
  const baseUrl = serverBaseUrl(server);
  if (!baseUrl) throw fail('its server address is not a plain host[:port]');

  const user = config.users.find((entry) => entry.name === context.user);
  if (!user) throw fail(`user "${context.user}" is not defined`);
  const token = user['auth-token']?.trim();
  if (!token) throw fail('it has no token. Log in with `argocd login`');

  return { name: contextName, baseUrl, token, warnings: [...warnings, ...serverWarnings(server)] };
};
