import type express from 'express';
import { logger } from './logging.js';

// Paths whose successful requests are logged at debug: a kubelet probes them every
// few seconds and they would drown the MCP traffic.
const QUIET_PATHS = new Set(['/healthz']);

export const clientAddress = (req: express.Request): string | undefined =>
  req.socket.remoteAddress ?? undefined;

// Fields that identify a request in the security and transport logs. Never includes
// Authorization or x-argocd-api-token.
export const requestContext = (req: express.Request): Record<string, unknown> => ({
  httpMethod: req.method,
  path: req.path,
  remoteAddress: clientAddress(req),
  userAgent: req.headers['user-agent'],
  sessionId: req.headers['mcp-session-id']
});

// One line per HTTP request once its response has finished (or the client went
// away). Registered first, so requests refused by the security middleware are
// logged too. For an SSE stream "finish" is when the stream ends, so durationMs is
// the stream's lifetime.
export const httpAccessLog = (): express.RequestHandler => (req, res, next) => {
  const startedAt = performance.now();
  let logged = false;
  const done = (aborted: boolean) => {
    if (logged) return;
    logged = true;
    const status = res.statusCode;
    const fields = {
      ...requestContext(req),
      status,
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
      ...(aborted ? { aborted: true } : {})
    };
    const message = `HTTP ${req.method} ${req.path} ${status}`;
    if (status >= 500) logger.error(fields, message);
    else if (status >= 400 || aborted) logger.warn(fields, message);
    else if (QUIET_PATHS.has(req.path)) logger.debug(fields, message);
    else logger.info(fields, message);
  };
  res.on('finish', () => done(false));
  // An SSE stream ends by the client disconnecting, which is not an abort.
  res.on('close', () =>
    done(
      !res.writableFinished &&
        !String(res.getHeader('content-type') ?? '').includes('text/event-stream')
    )
  );
  next();
};
