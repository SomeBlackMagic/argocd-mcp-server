import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import express from 'express';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { logger } from '../logging/logging.js';
import { instrumentTransport } from '../logging/mcpLogging.js';
import { httpAccessLog, requestContext } from '../logging/httpLogging.js';
import { createServer } from './server.js';
import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import {
  resolveDefaultCredentials,
  sessionCredentials,
  type DefaultCredentials,
  type SessionCredentials
} from './credentials.js';
import { tokenRegistryFromEnv } from './tokenRegistry.js';
import {
  applyListenerSecurity,
  resolveListenerSecurity,
  type ListenerSecurityOptions
} from './security.js';
import { closeListener, createDrainGate, trackSession, type TrackedSession } from './shutdown.js';

// Load the base-URL -> token registry once at startup from the JSON file at
// ARGOCD_TOKEN_REGISTRY_PATH. Shared across all connections; read-only after
// construction.
const tokenRegistry = tokenRegistryFromEnv();

export const connectStdioTransport = () => {
  const server = createServer({ ...resolveDefaultCredentials(), tokenRegistry });

  logger.info('Connecting to stdio transport');
  const transport = new StdioServerTransport();
  server
    .connect(transport)
    .then(() => instrumentTransport(transport, { transport: 'stdio' }))
    .catch((err) => logger.error({ err }, 'Failed to connect stdio transport'));
  return {
    // Closing the server closes its transport, which stops reading stdin.
    shutdown: () => server.close()
  };
};

// A started network transport. shutdown() stops accepting connections, lets
// in-flight requests finish within graceMs, closes every open MCP session and
// resolves once the listener has fully stopped.
export type RunningTransport = HttpServer & { shutdown: (graceMs?: number) => Promise<void> };

export type TransportOptions = ListenerSecurityOptions;

// Liveness probe, registered before the security middleware: a kubelet probe
// addresses the pod IP and carries no bearer token. Reports only that we are up.
const registerHealthz = (app: express.Express) => {
  app.get('/healthz', (_, res) => {
    res.status(200).json({ status: 'ok' });
  });
};

// Log the address actually bound, so an operator can see whether the listener is
// loopback-only or exposed. Both handlers hang off events rather than
// app.listen()'s callback, which Express invokes even when the bind fails, with
// server.address() still null.
//
// openSessions is read at shutdown time, so it sees the sessions open by then.
// drainGate must already be mounted in front of the MCP routes.
const listen = (
  app: express.Express,
  bindAddress: string,
  port: number,
  label: string,
  drainGate: ReturnType<typeof createDrainGate>,
  openSessions: () => TrackedSession[]
): RunningTransport => {
  const server = app.listen(port, bindAddress);
  server.on('listening', () => {
    const { address, port: boundPort } = server.address() as AddressInfo;
    logger.info(`${label} listening on ${address}:${boundPort}`);
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    logger.error(`${label} could not bind ${bindAddress}:${port}: ${err.code ?? err.message}`);
    process.exit(1);
  });
  // The bind completes asynchronously, even for an IP literal. Until it does,
  // server.listening is false and close() cannot cancel it, so a shutdown that
  // did not wait would take the server for stopped and leave the port to open.
  const bound = new Promise<void>((resolve) => {
    server.once('listening', resolve);
    server.once('error', () => resolve());
  });
  return Object.assign(server, {
    shutdown: async (graceMs?: number) => {
      logger.info(`${label} shutting down`);
      drainGate.close();
      await bound;
      await closeListener(server, openSessions(), graceMs);
    }
  });
};

// Resolve the session-level ArgoCD credentials from headers or the defaults
// (env vars or an argocd CLI context, see credentials.ts).
//
// The API token is only ever accepted here (x-argocd-api-token header or the
// configured defaults) — never as a tool-call argument — so the secret
// stays in the transport layer and out of prompts/model context.
//
// The token is normally MANDATORY and the connection is rejected when it is
// missing. The exception is when a token registry (ARGOCD_TOKEN_REGISTRY_PATH)
// is configured: the per-call base URL can then resolve its token from the
// registry, so a tokenless connection is allowed.
//
// The base URL is optional at this level: when it is absent, callers may supply
// it per call via the argocdBaseUrl tool argument.
//
// These are outbound credentials only. Inbound authorization is the listener's
// job (MCP_AUTH_TOKEN, see security.ts).
const resolveCredentials = (
  req: express.Request,
  res: express.Response,
  defaults: DefaultCredentials
): SessionCredentials | null => {
  const credentials = sessionCredentials(defaults, {
    baseUrl: req.headers['x-argocd-base-url'] as string | undefined,
    apiToken: req.headers['x-argocd-api-token'] as string | undefined
  });
  if (!credentials.argocdApiToken && tokenRegistry.getSize() === 0) {
    logger.warn(
      requestContext(req),
      'Rejected connection: no ArgoCD API token (x-argocd-api-token header or ARGOCD_API_TOKEN) and no token registry'
    );
    res
      .status(400)
      .send(
        'x-argocd-api-token must be provided in the request header (or the ARGOCD_API_TOKEN env var), ' +
          'or a token registry must be configured via ARGOCD_TOKEN_REGISTRY_PATH.'
      );
    return null;
  }
  return credentials;
};

export const connectSSETransport = (options: TransportOptions): RunningTransport => {
  const security = resolveListenerSecurity(options);
  const { port } = options;
  const defaults = resolveDefaultCredentials();
  const app = express();
  app.use(httpAccessLog());
  registerHealthz(app);
  applyListenerSecurity(app, security);
  const drainGate = createDrainGate();
  app.use(drainGate.middleware);
  const transports: { [sessionId: string]: SSEServerTransport } = {};
  const sessions: { [sessionId: string]: TrackedSession } = {};

  app.get('/sse', async (req, res) => {
    // Same credential requirement as the http transport. Without it the handler
    // built an McpServer with empty credentials and held it until the socket
    // closed, one per connection.
    const credentials = resolveCredentials(req, res, defaults);
    if (!credentials) return;
    const server = createServer({ ...credentials, tokenRegistry });

    const transport = new SSEServerTransport('/messages', res);
    transports[transport.sessionId] = transport;
    res.on('close', () => {
      delete transports[transport.sessionId];
      delete sessions[transport.sessionId];
    });
    await server.connect(transport);
    instrumentTransport(transport, { transport: 'sse', sessionId: transport.sessionId });
    sessions[transport.sessionId] = trackSession(transport);
  });

  app.post('/messages', async (req, res) => {
    const sessionId = req.query.sessionId as string;
    const transport = transports[sessionId];
    if (transport) {
      await transport.handlePostMessage(req, res);
    } else {
      logger.warn(requestContext(req), `Unknown SSE session: ${sessionId}`);
      res.status(400).send(`No transport found for sessionId: ${sessionId}`);
    }
  });

  return listen(app, security.bindAddress, port, 'SSE transport', drainGate, () =>
    Object.values(sessions)
  );
};

export const connectHttpTransport = (
  options: TransportOptions & { stateless?: boolean; jsonResponse?: boolean }
): RunningTransport => {
  const security = resolveListenerSecurity(options);
  const { port, stateless = false, jsonResponse = false } = options;
  // In JSON mode the SDK keeps every finished response on a long-lived transport, and
  // closing a session mid-call leaves the pending POST unanswered. Stateless mode
  // builds a fresh transport per request, so neither can happen there.
  if (jsonResponse && !stateless) {
    throw new Error('--json-response requires --stateless.');
  }
  const defaults = resolveDefaultCredentials();
  const app = express();
  app.use(httpAccessLog());
  registerHealthz(app);
  applyListenerSecurity(app, security);
  const drainGate = createDrainGate();
  app.use(drainGate.middleware);
  // After the security middleware, so malformed JSON returns 401/403 rather than
  // the body parser's 400, which would tell a caller it passed the credential check.
  app.use(express.json());

  const httpTransports: { [sessionId: string]: StreamableHTTPServerTransport } = {};
  const httpSessions: { [sessionId: string]: TrackedSession } = {};

  app.post('/mcp', async (req, res) => {
    const sessionIdFromHeader = req.headers['mcp-session-id'] as string | undefined;
    let transport: StreamableHTTPServerTransport;

    if (!stateless && sessionIdFromHeader && httpTransports[sessionIdFromHeader]) {
      transport = httpTransports[sessionIdFromHeader];
    } else if (stateless || (!sessionIdFromHeader && isInitializeRequest(req.body))) {
      const credentials = resolveCredentials(req, res, defaults);
      if (!credentials) return;

      // Set once the server is connected, which is before any session can initialize.
      let session: TrackedSession | undefined;
      transport = new StreamableHTTPServerTransport(
        stateless
          ? { sessionIdGenerator: undefined, enableJsonResponse: jsonResponse }
          : {
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (newSessionId) => {
                httpTransports[newSessionId] = transport;
                if (session) httpSessions[newSessionId] = session;
              }
            }
      );

      if (!stateless) {
        transport.onclose = () => {
          if (transport.sessionId) {
            delete httpTransports[transport.sessionId];
            delete httpSessions[transport.sessionId];
          }
        };
      }

      const server = createServer({ ...credentials, tokenRegistry });
      await server.connect(transport);
      instrumentTransport(transport, { transport: stateless ? 'http-stateless' : 'http' });
      // Stateless mode keeps no sessions: its in-flight requests are open HTTP
      // responses, which closeListener waits for on its own.
      if (!stateless) session = trackSession(transport);
    } else {
      const errorMsg = sessionIdFromHeader
        ? `Invalid or expired session ID: ${sessionIdFromHeader}`
        : 'Bad Request: Not an initialization request and no valid session ID provided.';
      logger.warn({ ...requestContext(req), rpcMethod: req.body?.method }, errorMsg);
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: errorMsg },
        id: req.body?.id !== undefined ? req.body.id : null
      });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  });

  const handleSessionRequest = async (req: express.Request, res: express.Response) => {
    if (stateless) {
      res.status(405).send('Method Not Allowed in stateless mode');
      return;
    }
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !httpTransports[sessionId]) {
      logger.warn(requestContext(req), 'Invalid or missing session ID');
      res.status(400).send('Invalid or missing session ID');
      return;
    }
    await httpTransports[sessionId].handleRequest(req, res);
  };

  app.get('/mcp', handleSessionRequest);
  app.delete('/mcp', handleSessionRequest);

  return listen(
    app,
    security.bindAddress,
    port,
    `Http Stream transport${stateless ? ' (stateless mode)' : ''}${jsonResponse ? ' (json response mode)' : ''}`,
    drainGate,
    () => Object.values(httpSessions)
  );
};
