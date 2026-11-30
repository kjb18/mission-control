// OAuth lives on Supabase, not here: JSON 404 instead of the app's HTML page.
import { notFoundResponse } from "../server/agent-mcp/handler.js";

export const onRequest = ({ request }) => notFoundResponse(request);
