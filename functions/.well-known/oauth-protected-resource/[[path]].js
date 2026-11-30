// Tells MCP clients which OAuth server protects /api/mcp.
import { protectedResourceResponse } from "../../../server/agent-mcp/handler.js";

export const onRequestGet = ({ request, env }) => protectedResourceResponse(request, env);
