// Reads credentials from the config file written by the argocd CLI
// (`argocd login`). The CLI calls a named server + user pair a "context".

export type CliContext = {
  name: string;
  baseUrl: string;
  token: string;
  // Settings of the context this server does not honour. Safe to log.
  warnings: string[];
};

// Locate the config file the way the argocd CLI does.
export const cliConfigPath = (env: NodeJS.ProcessEnv, homeDir: string): string => {
  throw new Error(`not implemented: ${typeof env} ${homeDir}`);
};

// Read the file and resolve one context. Throws when it cannot be used.
export const loadCliContext = (configPath: string, contextName: string): CliContext => {
  throw new Error(`not implemented: ${configPath} ${contextName}`);
};
