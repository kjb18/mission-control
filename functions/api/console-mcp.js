// Cloudflare Pages Function: /api/console-mcp, the Barracks console MCP server.
// Owner tools only; scheduled agents connect to /api/mcp and never to this.
import { handleConsole } from "../../server/agent-mcp/handler.js";

export const onRequest = ({ request, env }) => handleConsole(request, env);
