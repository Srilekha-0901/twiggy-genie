import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  authenticateUserFromToken,
  extractBearerToken,
} from "../middleware/auth";
import type { UserProfile } from "../types";
import { executeTool, TOOL_DEFINITIONS } from "./tools";

function buildMcpServerForUser(user: UserProfile): McpServer {
  const server = new McpServer({
    name: "twiggy-genie-mcp",
    version: "1.0.0",
  });

  for (const def of TOOL_DEFINITIONS) {
    server.tool(
      def.name,
      def.description,
      def.schema.shape,
      async (args: Record<string, unknown>) => {
        const result = await executeTool(user, def.name, args);
        return {
          isError: Boolean(result.isError),
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result.data, null, 2),
            },
          ],
        };
      }
    );
  }

  return server;
}

/**
 * Stateless Streamable HTTP MCP endpoint mounted at `/mcp`.
 * Authenticates every request via Bearer JWT token tied to a single user profile.
 * Works cleanly with Claude Desktop, Cursor, MCP Inspector, and automated test harnesses
 * (no sticky session state lost across restarts or serverless workers!).
 */
export async function handleMcpRequest(
  req: Request,
  res: Response
): Promise<void> {
  if (req.method === "GET" || req.method === "DELETE") {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed. This MCP server runs in stateless Streamable HTTP mode (use POST /mcp).",
      },
      id: null,
    });
    return;
  }

  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy-genie-mcp"');
    res.status(401).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message:
          "Missing Bearer token. Obtain one via POST /api/eval/token or POST /api/auth/login.",
      },
      id: null,
    });
    return;
  }

  let user: UserProfile | null;
  try {
    user = await authenticateUserFromToken(token);
  } catch (err) {
    const errCode = (err as { code?: string })?.code;
    const errName = err instanceof Error ? err.name : "UnknownError";
    console.error(`MCP authentication database error (${errCode || errName})`);
    res.status(500).json({
      jsonrpc: "2.0",
      error: {
        code: -32603,
        message: "Internal MCP server error",
      },
      id: null,
    });
    return;
  }
  if (!user) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy-genie-mcp", error="invalid_token"');
    res.status(401).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Invalid or expired Bearer token.",
      },
      id: null,
    });
    return;
  }

  const server = buildMcpServerForUser(user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless per-request Streamable HTTP
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    const errCode = (err as { code?: string })?.code;
    const errName = err instanceof Error ? err.name : "UnknownError";
    console.error(`MCP request error (${errCode || errName})`);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal MCP server error",
        },
        id: null,
      });
    }
  }
}
