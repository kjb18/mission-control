// Supabase Edge Function: clickup-proxy
//
// Forwards requests to the ClickUp API with CLICKUP_API_KEY injected
// server-side — the key never reaches the browser. Requires a real
// authenticated owner session (see _shared/auth.ts); a request bearing
// only the public anon key gets a 401, not a forwarded ClickUp call.
//
// Input: { method?: "GET"|"POST"|"PUT", path: string, body?: object }
// `path` must start with /folder/, /list/, or /task/ — the only ClickUp
// endpoints this app actually uses — as defense in depth against an
// authenticated-but-compromised session being used to hit arbitrary
// ClickUp endpoints.
//
// GET /list/{id}/task returns one page of at most 100 tasks. The proxy follows
// the pages itself and returns every open task in a single { tasks } response,
// up to MAX_LIST_TASKS, so callers never see a truncated first page.
//
// Requires the Edge Function secret CLICKUP_API_KEY (`supabase secrets set`).

import { requireOwner, unauthorized, corsHeaders, errorMessage } from "../_shared/auth.ts";

const CLICKUP_BASE = "https://api.clickup.com/api/v2";
const ALLOWED_PATH = /^\/(folder|list|task)\//;
// A list's task collection (not a single /task/{id}); ClickUp pages it 100 at a time.
const LIST_TASKS_PATH = /^\/list\/[^/?]+\/task(\?.*)?$/;
const MAX_LIST_TASKS = 500;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const user = await requireOwner(req);
  if (!user) return unauthorized();

  try {
    const { method = "GET", path, body } = await req.json();
    if (!path || !ALLOWED_PATH.test(path)) {
      throw new Error("Invalid or disallowed ClickUp path.");
    }

    const apiKey = Deno.env.get("CLICKUP_API_KEY");
    if (!apiKey) {
      throw new Error("CLICKUP_API_KEY is not set. Run `supabase secrets set CLICKUP_API_KEY=...`.");
    }

    if (method === "GET" && LIST_TASKS_PATH.test(path)) {
      // Open tasks only: include_closed is forced off whatever the caller sent.
      const [base, query = ""] = path.split("?");
      const params = new URLSearchParams(query);
      params.set("include_closed", "false");
      const tasks: unknown[] = [];
      let status = 200;
      for (let page = 0; tasks.length < MAX_LIST_TASKS; page++) {
        params.set("page", String(page));
        const res = await fetch(`${CLICKUP_BASE}${base}?${params}`, { headers: { Authorization: apiKey } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          // Surface ClickUp's error as-is rather than a partial list.
          return new Response(JSON.stringify(data), {
            status: res.status,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        status = res.status;
        const batch = Array.isArray(data.tasks) ? data.tasks : [];
        tasks.push(...batch);
        if (data.last_page === true || batch.length === 0) break;
      }
      return new Response(JSON.stringify({ tasks: tasks.slice(0, MAX_LIST_TASKS) }), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const res = await fetch(`${CLICKUP_BASE}${path}`, {
      method,
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const data = await res.json().catch(() => ({}));
    return new Response(JSON.stringify(data), {
      status: res.status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: errorMessage(error) }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
