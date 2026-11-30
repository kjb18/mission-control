// Any other /.well-known/ path: JSON 404 instead of the app's HTML page.
// The oauth-protected-resource folder is more specific, so it still wins.
import { notFoundResponse } from "../../server/agent-mcp/handler.js";

export const onRequest = ({ request }) => notFoundResponse(request);
