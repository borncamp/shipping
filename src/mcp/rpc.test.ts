import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PROTOCOL_VERSION,
  handleRpc,
  handleRpcRequest,
  JSON_RPC_ERRORS,
  type ToolDefinition,
} from "./rpc.js";

const SERVER = { name: "shipping-calc", version: "1.0.0" };

function tool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "Echoes its input.",
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
    handler: async (args) => ({ echoed: args.value }),
    ...overrides,
  };
}

const TOOLS = [tool()];

describe("initialize", () => {
  it("echoes a protocol version the server speaks", async () => {
    const response = await handleRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28" } },
      TOOLS,
      SERVER,
    );
    expect((response as any).result.protocolVersion).toBe("2026-07-28");
  });

  it("accepts an older revision rather than forcing a downgrade", async () => {
    const response = await handleRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      TOOLS,
      SERVER,
    );
    expect((response as any).result.protocolVersion).toBe("2024-11-05");
  });

  it("falls back to its own default for a version it does not know", async () => {
    const response = await handleRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      TOOLS,
      SERVER,
    );
    expect((response as any).result.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION);
  });

  it("reports the server identity and tool capability", async () => {
    const response = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize" }, TOOLS, SERVER);

    expect((response as any).result.serverInfo).toEqual(SERVER);
    expect((response as any).result.capabilities).toEqual({ tools: {} });
  });

  it("does not advertise listChanged", async () => {
    // Advertising it invites a client to open a long-lived listen stream, which
    // on Workers pins an invocation open for a tool list that never changes.
    const response = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize" }, TOOLS, SERVER);
    expect((response as any).result.capabilities.tools).not.toHaveProperty("listChanged");
  });
});

describe("tools/list", () => {
  it("returns name, description and schema, but never the handler", async () => {
    const response = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, TOOLS, SERVER);

    expect((response as any).result.tools).toEqual([
      { name: "echo", description: "Echoes its input.", inputSchema: TOOLS[0]!.inputSchema },
    ]);
    expect(JSON.stringify(response)).not.toContain("handler");
  });
});

describe("tools/call", () => {
  it("returns the tool's output as JSON text content", async () => {
    const response = await handleRpc(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { value: "hi" } } },
      TOOLS,
      SERVER,
    );

    const content = (response as any).result.content;
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toEqual({ echoed: "hi" });
    expect((response as any).result.isError).toBeUndefined();
  });

  it("reports a thrown tool error as isError, not a JSON-RPC error", async () => {
    // A tool rejecting its input is a normal outcome the model should read and
    // correct, not a protocol fault.
    const throwing = [tool({ handler: async () => { throw new Error("state must be two letters"); } })];

    const response = await handleRpc(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo", arguments: {} } },
      throwing,
      SERVER,
    );

    expect((response as any).error).toBeUndefined();
    expect((response as any).result.isError).toBe(true);
    expect((response as any).result.content[0].text).toBe("state must be two letters");
  });

  it("rejects an unknown tool with invalidParams", async () => {
    const response = await handleRpc(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } },
      TOOLS,
      SERVER,
    );
    expect((response as any).error.code).toBe(JSON_RPC_ERRORS.invalidParams);
    expect((response as any).error.message).toContain("nope");
  });

  it("defaults missing arguments to an empty object", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    await handleRpc(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "echo" } },
      [tool({ handler })],
      SERVER,
    );
    expect(handler).toHaveBeenCalledWith({});
  });
});

describe("notifications", () => {
  it("answers nothing to a message with no id", async () => {
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, TOOLS, SERVER))
      .toBeNull();
  });

  it("answers nothing to an unknown method sent as a notification", async () => {
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/something" }, TOOLS, SERVER))
      .toBeNull();
  });

  it("still errors on an unknown method that carries an id", async () => {
    const response = await handleRpc({ jsonrpc: "2.0", id: 7, method: "frobnicate" }, TOOLS, SERVER);
    expect((response as any).error.code).toBe(JSON_RPC_ERRORS.methodNotFound);
  });
});

describe("handleRpcRequest", () => {
  it("reports malformed JSON as a parse error", async () => {
    const { status, body } = await handleRpcRequest("{not json", TOOLS, SERVER);

    expect(status).toBe(200);
    expect((body as any).error.code).toBe(JSON_RPC_ERRORS.parse);
  });

  it("answers 202 with no body for a lone notification", async () => {
    const { status, body } = await handleRpcRequest(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      TOOLS,
      SERVER,
    );
    expect(status).toBe(202);
    expect(body).toBeNull();
  });

  it("answers a batch with one response per request, in order", async () => {
    const { status, body } = await handleRpcRequest(
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "ping" },
      ]),
      TOOLS,
      SERVER,
    );

    expect(status).toBe(200);
    // The notification drops out; the two requests keep their ids.
    expect((body as any[]).map((entry) => entry.id)).toEqual([1, 2]);
  });

  it("answers 202 to a batch of nothing but notifications", async () => {
    const { status, body } = await handleRpcRequest(
      JSON.stringify([{ jsonrpc: "2.0", method: "notifications/initialized" }]),
      TOOLS,
      SERVER,
    );
    expect(status).toBe(202);
    expect(body).toBeNull();
  });

  it("rejects a request with no method", async () => {
    const { body } = await handleRpcRequest(JSON.stringify({ jsonrpc: "2.0", id: 1 }), TOOLS, SERVER);
    expect((body as any).error.code).toBe(JSON_RPC_ERRORS.invalidRequest);
  });
});
