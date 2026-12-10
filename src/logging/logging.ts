import { pino, type DestinationStream, type LoggerOptions } from 'pino';
import pretty from 'pino-pretty';

// Logs go to stderr, so the stdio transport's stdout stays a clean JSON-RPC stream.
//
//   LOG_LEVEL   trace | debug | info (default) | warn | error | fatal | silent
//   LOG_FORMAT  json (default): one JSON object per line, for log collectors
//               pretty: human-readable, colorized on a TTY, for local debugging
//
// Read when this module loads; index.ts loads .env before importing anything.

const options: LoggerOptions = {
  level: process.env.LOG_LEVEL?.trim().toLowerCase() || 'info',
  // "level":"info" rather than "level":30, and an ISO timestamp.
  formatters: { level: (label) => ({ level: label }) },
  timestamp: pino.stdTimeFunctions.isoTime
};

const destination = (): DestinationStream => {
  const format = process.env.LOG_FORMAT?.trim().toLowerCase() || 'json';
  if (format === 'pretty') {
    // In-process rather than a worker transport, which a bundled dist/ cannot resolve.
    return pretty({ destination: 2, colorize: process.stderr.isTTY, sync: true });
  }
  return pino.destination({ dest: 2, sync: true });
};

const createLogger = () => {
  try {
    return pino(options, destination());
  } catch (err) {
    // An unknown LOG_LEVEL makes pino throw; fall back rather than refuse to start.
    const fallback = pino({ ...options, level: 'info' }, destination());
    fallback.warn(
      `Ignoring invalid LOG_LEVEL "${process.env.LOG_LEVEL}": ${(err as Error).message}`
    );
    return fallback;
  }
};

export const logger = createLogger();

if (!['json', 'pretty', ''].includes(process.env.LOG_FORMAT?.trim().toLowerCase() ?? '')) {
  logger.warn(`Unknown LOG_FORMAT "${process.env.LOG_FORMAT}", using json`);
}
