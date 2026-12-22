import type { Server as ProtocolServer } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';

// People answer these, possibly from a chat app, so allow more than the SDK's
// default of one minute.
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

// Values are shown as JSON so that a line break in an argument cannot pass for
// another line of the request.
const describeCall = (tool: string, baseUrl: string, args: Record<string, unknown>): string =>
  [
    `Allow ${tool} on ${baseUrl}?`,
    ...Object.entries(args)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `${name}: ${JSON.stringify(value)}`)
  ].join('\n');

// Ask the user, through the MCP client, to allow one tool call. Resolves only if
// they accept; a refusal, timeout, cancellation or error rejects.
export const requestApproval = async (
  server: ProtocolServer,
  call: { tool: string; baseUrl: string; args: Record<string, unknown> },
  extra: { requestId: RequestId; signal: AbortSignal }
): Promise<void> => {
  if (!server.getClientCapabilities()?.elicitation?.form) {
    throw new Error(
      `${call.tool} was not run: MCP_REQUIRE_APPROVAL is set, but approval cannot be requested. ` +
        'The MCP client must support elicitation, and the server must not run with --stateless.'
    );
  }

  let action: string;
  try {
    ({ action } = await server.elicitInput(
      {
        message: describeCall(call.tool, call.baseUrl, call.args),
        // No fields: accepting or declining is the whole answer.
        requestedSchema: { type: 'object', properties: {} }
      },
      {
        timeout: APPROVAL_TIMEOUT_MS,
        signal: extra.signal,
        // Over HTTP this sends the request on the tool call's own response
        // stream, so it does not depend on the client's optional GET stream.
        relatedRequestId: extra.requestId
      }
    ));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${call.tool} was not run: not approved (${reason})`);
  }
  if (action !== 'accept') {
    throw new Error(`${call.tool} was not run: not approved by the user (${action})`);
  }
};
