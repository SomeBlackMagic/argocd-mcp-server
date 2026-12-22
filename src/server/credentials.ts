import { homedir } from 'node:os';
import { cliConfigPath, loadCliContext } from '../argocd/cliConfig.js';
import { logger } from '../logging/logging.js';
import { TokenRegistry } from './tokenRegistry.js';

// The default ArgoCD credentials of the process: either ARGOCD_BASE_URL +
// ARGOCD_API_TOKEN, or a context of the argocd CLI config (ARGOCD_CONTEXT).

// A function is called for every tool call, so a renewed token is picked up.
export type ApiTokenSource = string | (() => string);

export type SessionCredentials = {
  argocdBaseUrl: string;
  argocdApiToken: ApiTokenSource;
};

export type DefaultCredentials = SessionCredentials & { source: 'env' | 'context' };

// Expiry of a JWT in milliseconds, or undefined when the token does not state one.
// Only used for a better error message: ArgoCD is what verifies the token.
const tokenExpiry = (token: string): number | undefined => {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof claims.exp === 'number' ? claims.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
};

const contextCredentials = (contextName: string, configPath: string): DefaultCredentials => {
  const { baseUrl, warnings } = loadCliContext(configPath, contextName);
  logger.info(`Using argocd context "${contextName}" (${baseUrl}) from "${configPath}"`);
  for (const warning of warnings) logger.warn(`argocd context "${contextName}": ${warning}`);

  // Read again on every call: CLI tokens are short-lived and `argocd relogin`
  // replaces them in the file.
  const readToken = (): string => {
    const current = loadCliContext(configPath, contextName);
    if (current.baseUrl !== baseUrl) {
      throw new Error(
        `The server of argocd context "${contextName}" changed from ${baseUrl} to ` +
          `${current.baseUrl}. Restart the MCP server to use it.`
      );
    }
    const expiry = tokenExpiry(current.token);
    if (expiry !== undefined && expiry <= Date.now()) {
      throw new Error(
        `The token of argocd context "${contextName}" has expired. ` +
          'Select the context with `argocd context` and run `argocd relogin`, then try again.'
      );
    }
    return current.token;
  };
  return { source: 'context', argocdBaseUrl: baseUrl, argocdApiToken: readToken };
};

// Pick the credential source. Throws on a conflicting or unusable configuration.
export const resolveDefaultCredentials = (
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): DefaultCredentials => {
  const contextName = env.ARGOCD_CONTEXT?.trim();
  if (!contextName) {
    if (env.ARGOCD_CONFIG_PATH?.trim()) {
      throw new Error('ARGOCD_CONFIG_PATH has no effect without ARGOCD_CONTEXT. Set both.');
    }
    return {
      source: 'env',
      argocdBaseUrl: env.ARGOCD_BASE_URL || '',
      argocdApiToken: env.ARGOCD_API_TOKEN || ''
    };
  }
  const conflicting = ['ARGOCD_API_TOKEN', 'ARGOCD_BASE_URL'].filter((name) => env[name]?.trim());
  if (conflicting.length) {
    throw new Error(
      `ARGOCD_CONTEXT cannot be combined with ${conflicting.join(' and ')}: ` +
        'the context supplies both the base URL and the token.'
    );
  }
  return contextCredentials(contextName, cliConfigPath(env, homeDir));
};

// Combine the defaults with what a client sent in the x-argocd-* headers.
export const sessionCredentials = (
  defaults: DefaultCredentials,
  headers: { baseUrl?: string; apiToken?: string }
): SessionCredentials => {
  const argocdBaseUrl = headers.baseUrl || defaults.argocdBaseUrl;
  if (headers.apiToken) return { argocdBaseUrl, argocdApiToken: headers.apiToken };
  // A context token belongs to the server of its context. Pairing it with a base
  // URL chosen by the client would send it to a host of the client's choice.
  const foreign =
    defaults.source === 'context' &&
    TokenRegistry.normalize(argocdBaseUrl) !== TokenRegistry.normalize(defaults.argocdBaseUrl);
  return { argocdBaseUrl, argocdApiToken: foreign ? '' : defaults.argocdApiToken };
};
