import { Hono } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authMiddleware } from "../middleware/auth.ts";
import { budgetData } from "../lib/budget-data.ts";
import { buildMcpServer } from "../lib/mcp-tools.ts";

/**
 * MCP over Streamable HTTP, stateless, JSON responses (no SSE stream).
 * Auth: the same JWT as the app, as `Authorization: Bearer <token>`.
 */
const mcpRoutes = new Hono();
mcpRoutes.use("*", authMiddleware);

mcpRoutes.post("/", async (c) => {
  const server = buildMcpServer(budgetData, c.get("user").id);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(c.req.raw);
  } finally {
    // JSON responses are complete once handleRequest returns; nothing stays open.
    await server.close();
  }
});

// Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
mcpRoutes.on(["GET", "DELETE"], "/", (c) => {
  c.header("Allow", "POST");
  return c.json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  }, 405);
});

export { mcpRoutes };
