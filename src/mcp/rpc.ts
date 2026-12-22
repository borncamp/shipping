/**
 * The MCP wire protocol, and nothing about shipping.
 *
 * Streamable HTTP in the current revision is stateless POST-only JSON-RPC: no
 * sessions, no GET stream, no resumability. That makes the whole server surface
 * four methods, which is why this is hand-written rather than a dependency --
 * an SDK plus a schema validator would be two production packages in front of a
 * carrier callback that has a 10s Shopify budget, no retries, and 10ms of CPU
 * per invocation on the Workers free plan.
 *
 * Everything shipping-specific lives in tools.ts. If a client ever needs
 * something this does not implement, swapping in the official SDK replaces this
 * file alone.
 */

/** Revisions this server will answer to, newest first. */
const SUPPORTED_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema, written as a literal. */
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ServerInfo {
  name: string;
  version: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Handle one JSON-RPC message.
 *
 * Returns null for a notification -- a message with no `id`, which the spec says
 * must not be answered. The caller turns that into 202 with an empty body.
 */
export async function handleRpc(
  message: unknown,
  tools: ToolDefinition[],
  serverInfo: ServerInfo,
): Promise<Record<string, unknown> | null> {
  const request = (message ?? {}) as JsonRpcRequest;
  const id = request.id ?? null;
  const isNotification = request.id === undefined || request.id === null;

  if (typeof request.method !== "string") {
    return isNotification ? null : error(id, JSON_RPC_ERRORS.invalidRequest, "Missing method");
  }

  switch (request.method) {
    case "initialize": {
      // Echo the client's version when we speak it, so a client on an older
      // revision is not told to downgrade by a server that would have coped.
      const asked = request.params?.protocolVersion;
      const protocolVersion =
        typeof asked === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : DEFAULT_PROTOCOL_VERSION;

      return result(id, {
        protocolVersion,
        // listChanged is deliberately absent. Advertising it invites a client to
        // open a long-lived listen stream, which on Workers would pin an
        // invocation open for no benefit -- this tool list never changes at runtime.
        capabilities: { tools: {} },
        serverInfo,
      });
    }

    // Notifications carry no id and get no response.
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return result(id, {});

    case "tools/list":
      return result(id, {
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });

    case "tools/call": {
      const name = request.params?.name;
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) {
        return error(id, JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${String(name)}`);
      }

      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const output = await tool.handler(args);
        return result(id, {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        });
      } catch (thrown) {
        // A tool that rejects its input is a normal outcome, not a protocol
        // fault: it comes back as an error RESULT so the model can read the
        // message and correct itself, rather than as a JSON-RPC error.
        return result(id, {
          content: [{ type: "text", text: (thrown as Error).message }],
          isError: true,
        });
      }
    }

    default:
      return isNotification
        ? null
        : error(id, JSON_RPC_ERRORS.methodNotFound, `Unknown method: ${request.method}`);
  }
}

/**
 * Parse a request body and dispatch it.
 *
 * Returns the response body and HTTP status. A notification yields 202 with no
 * body, which is what the spec asks for.
 */
export async function handleRpcRequest(
  rawBody: string,
  tools: ToolDefinition[],
  serverInfo: ServerInfo,
): Promise<{ status: number; body: unknown }> {
  let message: unknown;
  try {
    message = JSON.parse(rawBody);
  } catch {
    return {
      status: 200,
      body: error(null, JSON_RPC_ERRORS.parse, "Invalid JSON"),
    };
  }

  // A batch is a JSON array. Notifications drop out, and an all-notification
  // batch correctly produces nothing.
  if (Array.isArray(message)) {
    const responses = (
      await Promise.all(message.map((entry) => handleRpc(entry, tools, serverInfo)))
    ).filter((entry): entry is Record<string, unknown> => entry !== null);
    return responses.length === 0
      ? { status: 202, body: null }
      : { status: 200, body: responses };
  }

  const response = await handleRpc(message, tools, serverInfo);
  return response === null ? { status: 202, body: null } : { status: 200, body: response };
}

function result(id: string | number | null, payload: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, result: payload };
}

function error(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export { SUPPORTED_PROTOCOL_VERSIONS, DEFAULT_PROTOCOL_VERSION };
