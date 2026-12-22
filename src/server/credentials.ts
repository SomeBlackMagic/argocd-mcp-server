// The default ArgoCD credentials of the process: either ARGOCD_BASE_URL +
// ARGOCD_API_TOKEN, or a context of the argocd CLI config (ARGOCD_CONTEXT).

// A function is called for every tool call, so a renewed token is picked up.
export type ApiTokenSource = string | (() => string);

export type SessionCredentials = {
  argocdBaseUrl: string;
  argocdApiToken: ApiTokenSource;
};

export type DefaultCredentials = SessionCredentials & { source: 'env' | 'context' };

// Pick the credential source. Throws on a conflicting or unusable configuration.
export const resolveDefaultCredentials = (
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string
): DefaultCredentials => {
  throw new Error(`not implemented: ${typeof env} ${homeDir}`);
};

// Combine the defaults with what a client sent in the x-argocd-* headers.
export const sessionCredentials = (
  defaults: DefaultCredentials,
  headers: { baseUrl?: string; apiToken?: string }
): SessionCredentials => {
  throw new Error(`not implemented: ${defaults.source} ${headers.baseUrl}`);
};
