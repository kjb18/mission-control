// Cloudflare Pages Function: /api/mcp, the agent MCP server.
// Uses the same SUPABASE_URL and SUPABASE_ANON_KEY variables as intake.js.
import { handleMcp } from "../../server/agent-mcp/handler.js";

export const onRequest = ({ request, env }) => handleMcp(request, env);
