export type SyncApplicationOptions = {
  appNamespace?: string;
  dryRun?: boolean;
  prune?: boolean;
  revision?: string;
  revisions?: string[];
  sourcePositions?: number[];
  resources?: { group?: string; kind: string; name: string; namespace?: string }[];
  strategy?: 'apply' | 'hook';
  force?: boolean;
  retryStrategy?: {
    limit: number;
    backoff?: { duration?: string; factor?: number; maxDuration?: string };
  };
  syncOptions?: string[];
};

// The JSON body ArgoCD's sync endpoint decodes. Declared here because the
// generated ApplicationApplicationSyncRequest does not match what the server
// accepts: it nests hook.force under syncStrategyApply (the server would ignore
// it) and types sourcePositions as strings (the server would reject them).
export type ApplicationSyncRequest = Omit<
  SyncApplicationOptions,
  'strategy' | 'force' | 'syncOptions'
> & {
  strategy?: { apply?: { force?: boolean }; hook?: { force?: boolean } };
  syncOptions?: { items: string[] };
};

// Returns undefined when no option is set, so the request is sent without a body.
export const buildSyncRequest = (
  options: SyncApplicationOptions
): ApplicationSyncRequest | undefined => {
  const { appNamespace, revision, strategy, force, syncOptions, ...rest } = options;

  // ArgoCD ignores revisions without positions, and indexes revisions by
  // position without checking the length.
  if (rest.revisions?.length !== rest.sourcePositions?.length) {
    throw new Error('revisions and sourcePositions must be provided together, with equal lengths');
  }

  const request: ApplicationSyncRequest = { ...rest };
  if (appNamespace) request.appNamespace = appNamespace;
  if (revision) request.revision = revision;
  if (syncOptions) request.syncOptions = { items: syncOptions };
  if (strategy || force) {
    request.strategy = { [strategy ?? 'hook']: force ? { force } : {} };
  }

  return Object.values(request).some((value) => value !== undefined) ? request : undefined;
};
