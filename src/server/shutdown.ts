import type { Server } from 'node:http';
import type express from 'express';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type RequestId
} from '@modelcontextprotocol/sdk/types.js';
import { logger } from '../logging/logging.js';

// How long a stopping listener waits for in-flight requests (tool calls included)
// to finish before it closes their sessions and drops their sockets.
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

// Hard limit on the whole shutdown, after which the process exits anyway. Kept
// below Docker's default 10 s stop timeout, so `docker stop` sees a clean exit
// instead of escalating to SIGKILL.
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8_000;

// An open MCP session as shutdown sees it.
export type TrackedSession = {
  close: () => Promise<void>;
  // Requests received and not yet answered.
  activeCount: () => number;
  // Settles once nothing is in flight, or the transport has closed.
  drained: () => Promise<void>;
};

// Count the requests a session has received and not yet answered. Closing a
// session's transport ends the stream its responses travel on, so a tool call
// still running at that moment would lose its result, and the caller would not
// know whether a mutation went through.
//
// Wraps the transport's handlers, so call it after server.connect(transport),
// which installs them, and before the first request is handled.
export const trackSession = (transport: Transport): TrackedSession => {
  const pending = new Set<RequestId>();
  let closed = false;
  let waiters: (() => void)[] = [];

  const settle = () => {
    if (pending.size > 0 && !closed) return;
    const ready = waiters;
    waiters = [];
    for (const resolve of ready) resolve();
  };
  const finish = (id: RequestId | undefined) => {
    if (id === undefined) return;
    pending.delete(id);
    settle();
  };

  const onmessage = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if (isJSONRPCRequest(message)) {
      pending.add(message.id);
    } else if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
      // A cancelled request gets no response, so this is its only end.
      finish((message.params as { requestId?: RequestId } | undefined)?.requestId);
    }
    onmessage?.(message, extra);
  };

  // Count a request as done only once its response has been written out.
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    try {
      await send(message, options);
    } finally {
      if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
        finish(message.id ?? undefined);
      }
    }
  };

  const onclose = transport.onclose;
  transport.onclose = () => {
    closed = true;
    pending.clear();
    settle();
    onclose?.();
  };

  return {
    close: () => transport.close(),
    activeCount: () => pending.size,
    drained: () =>
      pending.size === 0 || closed
        ? Promise.resolve()
        : new Promise((resolve) => waiters.push(resolve))
  };
};

// Turns away requests that arrive once shutdown has begun. server.close() only
// stops new connections: a client on a keep-alive connection could otherwise keep
// starting tool calls, and the sessions would never drain.
export type DrainGate = {
  middleware: express.RequestHandler;
  close: () => void;
};

export const createDrainGate = (): DrainGate => {
  let draining = false;
  const middleware: express.RequestHandler = (_req, res, next) => {
    if (!draining) return next();
    res.setHeader('Connection', 'close');
    res.status(503).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Server is shutting down' },
      id: null
    });
  };
  return {
    middleware,
    close: () => {
      draining = true;
    }
  };
};

// Stop a listener:
//  1. refuse new connections;
//  2. close idle sessions at once, and busy ones as soon as their in-flight
//     requests are answered, or at the end of the grace period, whichever is first;
//  3. wait for the remaining HTTP requests (stateless mode keeps no sessions, so
//     its calls are only seen here); whatever is still open at the end of the
//     grace period is dropped.
export const closeListener = async (
  server: Server,
  sessions: TrackedSession[],
  graceMs: number = DEFAULT_SHUTDOWN_GRACE_MS
): Promise<void> => {
  // Already stopped, or never bound: close() would only report that as an error.
  if (!server.listening) return;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));

  let timer: NodeJS.Timeout | undefined;
  const graceOver = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), graceMs);
    timer.unref();
  });

  try {
    const inFlight = sessions.reduce((sum, session) => sum + session.activeCount(), 0);
    if (inFlight > 0) {
      logger.info(`Waiting up to ${graceMs} ms for ${inFlight} in-flight request(s)`);
    }

    let abandoned = 0;
    const results = await Promise.allSettled(
      sessions.map(async (session) => {
        await Promise.race([session.drained(), graceOver]);
        abandoned += session.activeCount();
        await session.close();
      })
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn(`Failed to close an MCP session: ${String(result.reason)}`);
      }
    }
    if (abandoned > 0) {
      logger.warn(
        `Abandoned ${abandoned} request(s) still running after the ${graceMs} ms grace period`
      );
    }

    // Keep-alive sockets with no request in flight would otherwise hold close() open.
    server.closeIdleConnections();
    if ((await Promise.race([closed, graceOver])) === 'timeout') {
      logger.warn('Dropping connections still open after the shutdown grace period');
      server.closeAllConnections();
      await closed;
    }
  } finally {
    clearTimeout(timer);
  }
};

type SignalTarget = Pick<NodeJS.Process, 'on' | 'off'>;

export type ShutdownSignalOptions = {
  signals?: NodeJS.Signals[];
  timeoutMs?: number;
  // Injectable for tests; default to the real process.
  target?: SignalTarget;
  exit?: (code: number) => void;
};

// Run `shutdown` on SIGTERM/SIGINT, then exit. In a container the server is PID 1,
// and the kernel drops signals PID 1 has no handler for, so without this
// `docker stop` waits out its timeout and kills the process.
//
// A second signal, or a shutdown that outlives timeoutMs, exits at once with 1.
// Returns a function that removes the handlers.
export const handleShutdownSignals = (
  shutdown: () => Promise<void>,
  {
    signals = ['SIGTERM', 'SIGINT'],
    timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    target = process,
    exit = (code) => process.exit(code)
  }: ShutdownSignalOptions = {}
): (() => void) => {
  let shuttingDown = false;
  let exited = false;

  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    // The logger writes asynchronously; flush so the shutdown lines are not lost.
    logger.flush(() => exit(code));
  };

  const onSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      logger.warn(`Received ${signal} again, exiting immediately`);
      exitOnce(1);
      return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down`);

    const timer = setTimeout(() => {
      logger.error(`Shutdown did not finish within ${timeoutMs} ms, exiting`);
      exitOnce(1);
    }, timeoutMs);
    timer.unref();

    shutdown().then(
      () => {
        clearTimeout(timer);
        logger.info('Shutdown complete');
        exitOnce(0);
      },
      (err) => {
        clearTimeout(timer);
        logger.error(`Shutdown failed: ${err instanceof Error ? err.message : String(err)}`);
        exitOnce(1);
      }
    );
  };

  for (const signal of signals) target.on(signal, onSignal);
  return () => {
    for (const signal of signals) target.off(signal, onSignal);
  };
};
