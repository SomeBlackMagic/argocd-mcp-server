import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from 'pino';
import { logger as rootLogger } from './logging.js';

// Logging of the MCP traffic itself: every JSON-RPC request the client sends, with
// its method and params (tool name and arguments for tools/call), and the response
// the model gets back, with its duration and whether it failed.
//
// Configuration (read on every message, so tests and .env can change it):
//   MCP_LOG_PAYLOADS=false        omit arguments and results; keep method, id, timing
//   MCP_LOG_MAX_PAYLOAD_LENGTH=N  truncate a serialized payload to N characters
//                                 (default 4096, 0 = no limit)

const DEFAULT_MAX_PAYLOAD_LENGTH = 4096;

// Argument keys whose values are never logged. Tool arguments carry no ArgoCD
// credential by design, but an application spec (helm values, plugin env) can.
const SENSITIVE_KEY =
  /(token|password|passwd|secret|authorization|cookie|api[-_]?key|private[-_]?key)/i;

export const REDACTED = '[REDACTED]';

const payloadsEnabled = (): boolean =>
  String(process.env.MCP_LOG_PAYLOADS ?? 'true')
    .trim()
    .toLowerCase() !== 'false';

const maxPayloadLength = (): number => {
  const raw = process.env.MCP_LOG_MAX_PAYLOAD_LENGTH;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_PAYLOAD_LENGTH;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_PAYLOAD_LENGTH;
};

export const redact = (value: unknown, depth = 0): unknown => {
  if (depth > 32 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key) ? REDACTED : redact(item, depth + 1)
    ])
  );
};

// Keep a payload as structured JSON when it fits, so log tooling can query it;
// otherwise log a truncated string and its full length.
export const formatPayload = (value: unknown): unknown => {
  if (value === undefined) return undefined;
  const limit = maxPayloadLength();
  if (limit === 0) return value;
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? '';
  } catch {
    return '[unserializable]';
  }
  if (serialized.length <= limit) return value;
  return {
    truncated: true,
    length: serialized.length,
    preview: serialized.slice(0, limit)
  };
};

type PendingRequest = { method: string; tool?: string; startedAt: number };

type JsonRpcRequestLike = {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
};
type JsonRpcResponseLike = {
  id?: string | number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
};

const isRequest = (m: JSONRPCMessage): boolean => 'method' in m && 'id' in m;
const isNotification = (m: JSONRPCMessage): boolean => 'method' in m && !('id' in m);
const isResponse = (m: JSONRPCMessage): boolean =>
  !('method' in m) && ('result' in m || 'error' in m);

// Text of a tool result, as the model sees it.
const toolResultText = (result: Record<string, unknown> | undefined): string | undefined => {
  const content = result?.content;
  if (!Array.isArray(content)) return undefined;
  const texts = content
    .filter(
      (c): c is { type: 'text'; text: string } => c?.type === 'text' && typeof c.text === 'string'
    )
    .map((c) => c.text);
  return texts.length > 0 ? texts.join('\n') : undefined;
};

// Hook a connected transport's inbound and outbound messages. Call after
// server.connect(): Protocol.connect installs its own onmessage, which this wraps.
// The context is bound into a child logger; sessionId is read lazily because the
// Streamable HTTP transport only assigns it while handling initialize.
export const instrumentTransport = (
  transport: Transport,
  context: { transport: string; [key: string]: unknown },
  log: Logger = rootLogger
): void => {
  const pending = new Map<string | number, PendingRequest>();
  const base = log.child(context);
  const withSession = () =>
    transport.sessionId ? base.child({ sessionId: transport.sessionId }) : base;

  const inbound = transport.onmessage;
  transport.onmessage = (message, extra) => {
    try {
      logInbound(message);
    } catch (err) {
      base.debug({ err }, 'failed to log inbound MCP message');
    }
    inbound?.(message, extra);
  };

  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    try {
      logOutbound(message);
    } catch (err) {
      base.debug({ err }, 'failed to log outbound MCP message');
    }
    return send(message, options);
  };

  const logInbound = (message: JSONRPCMessage) => {
    const l = withSession();
    if (isRequest(message)) {
      const { id, method = '', params } = message as JsonRpcRequestLike;
      const tool = method === 'tools/call' ? (params?.name as string | undefined) : undefined;
      pending.set(id!, { method, tool, startedAt: performance.now() });
      const fields: Record<string, unknown> = { rpc: 'request', id, method };
      if (tool) fields.tool = tool;
      if (payloadsEnabled()) {
        if (tool) fields.arguments = formatPayload(redact(params?.arguments ?? {}));
        else if (params && method !== 'initialize') fields.params = formatPayload(redact(params));
        else if (method === 'initialize') {
          fields.clientInfo = params?.clientInfo;
          fields.protocolVersion = params?.protocolVersion;
        }
      }
      l.info(fields, tool ? `MCP request tools/call ${tool}` : `MCP request ${method}`);
    } else if (isNotification(message)) {
      const { method, params } = message as JsonRpcRequestLike;
      if (method === 'notifications/cancelled') {
        // A cancelled request gets no response, so it leaves pending here.
        const requestId = params?.requestId as string | number | undefined;
        const request = requestId !== undefined ? pending.get(requestId) : undefined;
        if (request) {
          pending.delete(requestId!);
          const fields: Record<string, unknown> = {
            rpc: 'cancelled',
            id: requestId,
            method: request.method,
            durationMs: Math.round((performance.now() - request.startedAt) * 10) / 10,
            reason: params?.reason
          };
          if (request.tool) fields.tool = request.tool;
          const label = request.tool ? `tools/call ${request.tool}` : request.method;
          l.info(fields, `MCP request ${label} cancelled by the client`);
          return;
        }
      }
      l.debug({ rpc: 'notification', direction: 'in', method }, `MCP notification ${method}`);
    } else if (isResponse(message)) {
      // A reply to a request this server sent the client (sampling, elicitation, ping).
      const { id, error } = message as JsonRpcResponseLike;
      l.debug({ rpc: 'response', direction: 'in', id, error }, 'MCP client response');
    }
  };

  const logOutbound = (message: JSONRPCMessage) => {
    const l = withSession();
    if (isResponse(message)) {
      const { id, result, error } = message as JsonRpcResponseLike;
      const request = id !== undefined ? pending.get(id) : undefined;
      if (id !== undefined) pending.delete(id);
      const durationMs =
        request !== undefined
          ? Math.round((performance.now() - request.startedAt) * 10) / 10
          : undefined;
      const method = request?.method;
      const tool = request?.tool;
      const label = tool ? `tools/call ${tool}` : (method ?? 'unknown');
      const fields: Record<string, unknown> = { rpc: 'response', id, method, durationMs };
      if (tool) fields.tool = tool;

      if (error) {
        fields.error = error;
        l.warn(fields, `MCP response ${label} failed: ${error.message}`);
        return;
      }

      const toolFailed = tool !== undefined && result?.isError === true;
      if (tool) fields.isError = result?.isError === true;
      if (payloadsEnabled()) {
        if (tool) {
          // For a tool the model sees the text content; log that rather than the
          // envelope, plus its size so oversized answers are easy to spot.
          const text = toolResultText(result);
          if (text !== undefined) {
            fields.responseLength = text.length;
            fields.response = formatPayload(text);
          } else {
            fields.result = formatPayload(result);
          }
        } else {
          fields.result = formatPayload(result);
        }
      }
      if (toolFailed) l.warn(fields, `MCP response ${label} returned an error`);
      else l.info(fields, `MCP response ${label}`);
    } else if (isNotification(message)) {
      const { method } = message as JsonRpcRequestLike;
      l.debug({ rpc: 'notification', direction: 'out', method }, `MCP notification ${method}`);
    } else if (isRequest(message)) {
      const { id, method } = message as JsonRpcRequestLike;
      l.debug({ rpc: 'request', direction: 'out', id, method }, `MCP server request ${method}`);
    }
  };

  const onclose = transport.onclose;
  transport.onclose = () => {
    if (pending.size > 0) {
      withSession().warn(
        {
          unanswered: [...pending.entries()].map(([id, p]) => ({
            id,
            method: p.method,
            tool: p.tool
          }))
        },
        'MCP transport closed with requests still unanswered'
      );
      pending.clear();
    }
    onclose?.();
  };
};
